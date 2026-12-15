// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 依赖 os/exec 子进程的 stdin 与 stdout；依赖 acptypes 的 JSON-RPC 信封
// [OUTPUT]: 提供 Conn（Call、Notify、Close、Done）与 Handler 接口
// [POS]: acp 包的传输层。一行一条 JSON 的 JSON-RPC 2.0 对等端：响应按 id 配对，通知在读循环内同步分发以保持顺序，agent 发来的请求各起一个 goroutine 以免阻塞读循环。解析前剥离 ANSI 转义，容忍命令行包装器在 stdout 上打 banners。同一个 Conn 也被 Codex 驱动用来驱动 `codex app-server`
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"
)

// Conn is one JSON-RPC 2.0 peer over an agent subprocess's stdio.
// ACP frames each message as one line of JSON, so the reader splits on newlines.
type Conn struct {
	cmd       *exec.Cmd
	stdin     io.WriteCloser
	handler   Handler
	nextId    atomic.Int64
	writeLock sync.Mutex
	pending   map[int64]chan *rpcMessage
	pendLock  sync.Mutex
	done      chan struct{}
	exited    chan struct{}
	closeOnce sync.Once
}

// Handler receives everything the agent sends to the client.
type Handler interface {
	HandleNotification(method string, params json.RawMessage)
	HandleRequest(ctx context.Context, method string, params json.RawMessage) (any, *RpcError)
}

func MakeConn(cmd *exec.Cmd, handler Handler) (*Conn, error) {
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("acp stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("acp stdout pipe: %w", err)
	}
	conn := &Conn{
		cmd:     cmd,
		stdin:   stdin,
		handler: handler,
		pending: make(map[int64]chan *rpcMessage),
		done:    make(chan struct{}),
		exited:  make(chan struct{}),
	}
	setProcessGroup(cmd)
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("acp start agent: %w", err)
	}
	go conn.readLoop(stdout)
	go conn.waitLoop()
	return conn, nil
}

func (c *Conn) WaitForExit() { <-c.exited }

func (c *Conn) Done() <-chan struct{} {
	return c.done
}

func (c *Conn) readLoop(stdout io.Reader) {
	reader := bufio.NewReaderSize(stdout, 1024*1024)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			c.dispatchLine(line)
		}
		if err != nil {
			c.Close()
			return
		}
	}
}

func (c *Conn) waitLoop() {
	defer close(c.exited)
	err := c.cmd.Wait()
	if err != nil {
		log.Printf("acp agent exited: %v\n", err)
	}
	c.Close()
}

// stripAnsi removes ANSI/VT100 escape sequences (CSI ... final byte) so stray terminal colour
// codes on stdout cannot corrupt a JSON-RPC frame.
func stripAnsi(line []byte) []byte {
	if !bytes.ContainsRune(line, 0x1b) {
		return line
	}
	out := make([]byte, 0, len(line))
	for i := 0; i < len(line); i++ {
		if line[i] != 0x1b {
			out = append(out, line[i])
			continue
		}
		i++
		if i < len(line) && line[i] == '[' {
			// CSI: consume until a final byte in 0x40-0x7e
			for i++; i < len(line); i++ {
				if line[i] >= 0x40 && line[i] <= 0x7e {
					break
				}
			}
		}
	}
	return out
}

func (c *Conn) dispatchLine(line []byte) {
	// Some CLI wrappers (notably Codex's app-server) may emit an ANSI-coloured banner on stdout
	// before the first JSON line; strip escape sequences so that noise cannot break framing.
	line = stripAnsi(line)
	if len(bytes.TrimSpace(line)) == 0 {
		return
	}
	var msg rpcMessage
	if err := json.Unmarshal(line, &msg); err != nil {
		log.Printf("acp: invalid json from agent: %v\n", err)
		return
	}
	hasId := len(msg.ID) > 0 && string(msg.ID) != "null"
	switch {
	case msg.Method != "" && hasId:
		go c.handleIncomingRequest(msg)
	case msg.Method != "":
		c.handler.HandleNotification(msg.Method, msg.Params)
	case hasId:
		c.deliverResponse(msg)
	}
}

func (c *Conn) handleIncomingRequest(msg rpcMessage) {
	ctx := context.Background()
	result, rpcErr := c.handler.HandleRequest(ctx, msg.Method, msg.Params)
	resp := map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(msg.ID)}
	if rpcErr != nil {
		resp["error"] = rpcErr
	} else {
		if result == nil {
			result = map[string]any{}
		}
		resp["result"] = result
	}
	c.writeJson(resp)
}

func (c *Conn) deliverResponse(msg rpcMessage) {
	var id int64
	if err := json.Unmarshal(msg.ID, &id); err != nil {
		return
	}
	c.pendLock.Lock()
	ch, ok := c.pending[id]
	delete(c.pending, id)
	c.pendLock.Unlock()
	if ok {
		ch <- &msg
	}
}

func (c *Conn) writeJson(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return c.writeBytes(data)
}

func (c *Conn) writeBytes(data []byte) error {
	c.writeLock.Lock()
	defer c.writeLock.Unlock()
	_, err := c.stdin.Write(data)
	return err
}

// Call sends a request and waits for its response.
func (c *Conn) Call(ctx context.Context, method string, params any, result any) error {
	id := c.nextId.Add(1)
	ch := make(chan *rpcMessage, 1)
	c.addPending(id, ch)
	req := map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params}
	if err := c.writeJson(req); err != nil {
		c.removePending(id)
		return fmt.Errorf("acp write %s: %w", method, err)
	}
	select {
	case resp := <-ch:
		if resp.Error != nil {
			return resp.Error
		}
		if result != nil && len(resp.Result) > 0 {
			return json.Unmarshal(resp.Result, result)
		}
		return nil
	case <-ctx.Done():
		c.removePending(id)
		return ctx.Err()
	case <-c.done:
		c.removePending(id)
		return fmt.Errorf("acp connection closed during %s", method)
	}
}

// Notify sends a notification, which expects no response.
func (c *Conn) Notify(method string, params any) error {
	return c.writeJson(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
}

func (c *Conn) addPending(id int64, ch chan *rpcMessage) {
	c.pendLock.Lock()
	defer c.pendLock.Unlock()
	c.pending[id] = ch
}

func (c *Conn) removePending(id int64) {
	c.pendLock.Lock()
	defer c.pendLock.Unlock()
	delete(c.pending, id)
}

// Close stops the agent: close stdin first so well-behaved agents exit on EOF,
// then kill the process after a grace period.
func (c *Conn) Close() {
	c.closeOnce.Do(func() {
		close(c.done)
		c.stdin.Close()
		go func() {
			time.Sleep(2 * time.Second)
			// unconditional: the wrapper may already have exited while the agent it spawned lives on
			killProcessTree(c.cmd)
		}()
	})
}
