// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 在本机运行仅允许 SFTP 子系统的 SSH 服务。
// [OUTPUT]: 验证 Files 无 wsh 路由时的文件操作。
// [POS]: 从文件 RPC 使用的入口覆盖 SSH 文件传输。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

package wshfs

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"io"
	"net"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"github.com/wavetermdev/waveterm/pkg/wshrpc"
	"golang.org/x/crypto/ssh"
)

func startTestSFTP(t *testing.T, home string) *ssh.Client {
	t.Helper()
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	config := &ssh.ServerConfig{NoClientAuth: true}
	config.AddHostKey(signer)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		raw, err := listener.Accept()
		if err != nil {
			return
		}
		defer raw.Close()
		conn, channels, requests, err := ssh.NewServerConn(raw, config)
		if err != nil {
			return
		}
		defer conn.Close()
		go ssh.DiscardRequests(requests)
		for pending := range channels {
			if pending.ChannelType() != "session" {
				pending.Reject(ssh.UnknownChannelType, "only session channels are allowed")
				continue
			}
			channel, requests, err := pending.Accept()
			if err != nil {
				continue
			}
			go func() {
				defer channel.Close()
				for request := range requests {
					var payload struct{ Name string }
					if request.Type != "subsystem" || ssh.Unmarshal(request.Payload, &payload) != nil || payload.Name != "sftp" {
						request.Reply(false, nil)
						continue
					}
					request.Reply(true, nil)
					server, err := sftp.NewServer(channel, sftp.WithServerWorkingDirectory(home))
					if err == nil {
						defer server.Close()
						server.Serve()
					}
					return
				}
			}()
		}
	}()
	client, err := ssh.Dial("tcp", listener.Addr().String(), &ssh.ClientConfig{
		User: "wave-files", HostKeyCallback: ssh.FixedHostKey(signer.PublicKey()), Timeout: 3 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.Close() })
	return client
}

func TestFilesOverSFTPWithoutForwarding(t *testing.T) {
	home := t.TempDir()
	client := startTestSFTP(t, home)
	if listener, err := client.ListenUnix("/tmp/wave-test.sock"); err == nil {
		listener.Close()
		t.Fatal("SSH server unexpectedly allowed Unix socket forwarding")
	}

	oldResolver := SSHClientForFiles
	SSHClientForFiles = func(string) (*ssh.Client, error) { return client, nil }
	t.Cleanup(func() { SSHClientForFiles = oldResolver })
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}

	const remoteHome = "wsh://files-host/~"
	dir, err := Stat(ctx, remoteHome)
	check(err)
	if !dir.IsDir || dir.Path != filepath.ToSlash(home) {
		t.Fatalf("unexpected home metadata: %+v", dir)
	}
	notes := remoteHome + "/notes"
	check(Mkdir(ctx, notes))
	draft := notes + "/draft"
	check(PutFile(ctx, wshrpc.FileData{
		Info: &wshrpc.FileInfo{Path: draft}, Data64: base64.StdEncoding.EncodeToString([]byte("hello")),
	}))
	check(Append(ctx, wshrpc.FileData{
		Info: &wshrpc.FileInfo{Path: draft}, Data64: base64.StdEncoding.EncodeToString([]byte(" world")),
	}))
	moved := notes + "/saved"
	check(Move(ctx, wshrpc.CommandFileCopyData{SrcUri: draft, DestUri: moved}))
	info, err := Join(ctx, notes, "saved")
	check(err)
	if info.Name != "saved" || !strings.HasPrefix(info.MimeType, "text/plain") {
		t.Fatalf("unexpected file metadata: %+v", info)
	}
	entries := ListEntriesStream(ctx, notes, nil)
	packet := <-entries
	check(packet.Error)
	if len(packet.Response.FileInfo) != 1 || packet.Response.FileInfo[0].Name != "saved" {
		t.Fatalf("unexpected listing: %+v", packet.Response)
	}
	for range entries {
	}
	ranged, err := Read(ctx, wshrpc.FileData{
		Info: &wshrpc.FileInfo{Path: moved}, At: &wshrpc.FileDataAt{Offset: 6, Size: 5},
	})
	check(err)
	if ranged.Data64 != base64.StdEncoding.EncodeToString([]byte("world")) {
		t.Fatalf("unexpected ranged data: %s", ranged.Data64)
	}

	reader, _, err := OpenSFTPFile(ctx, moved)
	check(err)
	data, err := io.ReadAll(reader)
	check(err)
	check(reader.Close())
	if string(data) != "hello world" {
		t.Fatalf("unexpected download: %q", data)
	}
	localDir := t.TempDir()
	localName := filepath.Join(localDir, "download.txt")
	localURI := "wsh://local/" + filepath.ToSlash(localName)
	check(Copy(ctx, wshrpc.CommandFileCopyData{SrcUri: moved, DestUri: localURI}))
	if err := Copy(ctx, wshrpc.CommandFileCopyData{SrcUri: moved, DestUri: localURI}); err == nil {
		t.Fatal("copy overwrote an existing file without permission")
	}
	check(os.WriteFile(localName, []byte("updated"), 0600))
	check(Copy(ctx, wshrpc.CommandFileCopyData{
		SrcUri: localURI, DestUri: moved, Opts: &wshrpc.FileCopyOpts{Overwrite: true},
	}))
	content, err := os.ReadFile(filepath.Join(home, "notes", "saved"))
	check(err)
	if string(content) != "updated" {
		t.Fatalf("unexpected copy result: %q", content)
	}

	check(Delete(ctx, wshrpc.CommandDeleteFileData{Path: notes, Recursive: true}))
	info, err = Stat(ctx, notes)
	check(err)
	if !info.NotFound || info.Dir != path.Dir(info.Path) {
		t.Fatalf("unexpected metadata after deletion: %+v", info)
	}
}
