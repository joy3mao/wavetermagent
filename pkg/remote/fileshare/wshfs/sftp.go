// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 使用已有 SSH 客户端打开 SFTP 子系统。
// [OUTPUT]: 提供远端文件元数据、目录、读取及写入操作。
// [POS]: 为桌面端文件 RPC 提供 SSH 文件传输。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

package wshfs

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"slices"
	"strings"

	"github.com/pkg/sftp"
	"github.com/wavetermdev/waveterm/pkg/remote/connparse"
	"github.com/wavetermdev/waveterm/pkg/util/fileutil"
	"github.com/wavetermdev/waveterm/pkg/wshrpc"
	"github.com/wavetermdev/waveterm/pkg/wshutil"
	"golang.org/x/crypto/ssh"
)

// SSHClientForFiles is set by wavesrv. Remote wsh processes use their existing RPC routes.
var SSHClientForFiles func(string) (*ssh.Client, error)

func isLocalFileHost(host string) bool {
	return host == "" || host == wshrpc.LocalConnName || strings.HasPrefix(host, "local:")
}

func useSFTP(conn *connparse.Connection) bool {
	return conn.GetType() == connparse.ConnectionTypeWsh && UsesSFTP(conn.Host)
}

// UsesSFTP reports which connection names use the desktop SSH file transport.
func UsesSFTP(host string) bool {
	return SSHClientForFiles != nil && !isLocalFileHost(host) && !strings.HasPrefix(host, "wsl://")
}

type sftpSession struct {
	*sftp.Client
	session *ssh.Session
	stop    func() bool
	home    string
}

func openSFTP(ctx context.Context, host string) (*sftpSession, error) {
	sshClient, err := SSHClientForFiles(host)
	if err != nil {
		return nil, err
	}
	type result struct {
		session *ssh.Session
		err     error
	}
	ready := make(chan result)
	go func() {
		session, err := sshClient.NewSession()
		select {
		case ready <- result{session, err}:
		case <-ctx.Done():
			if session != nil {
				session.Close()
			}
		}
	}()
	var session *ssh.Session
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case result := <-ready:
		if result.err != nil {
			return nil, fmt.Errorf("open SSH session for SFTP on %q: %w", host, result.err)
		}
		session = result.session
	}
	stop := context.AfterFunc(ctx, func() { session.Close() })
	client, err := startSFTP(session)
	if err != nil {
		stop()
		session.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("start SFTP on %q: %w", host, err)
	}
	return &sftpSession{Client: client, session: session, stop: stop}, nil
}

func startSFTP(session *ssh.Session) (*sftp.Client, error) {
	stdin, err := session.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := session.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := session.RequestSubsystem("sftp"); err != nil {
		return nil, fmt.Errorf("SSH service rejected the SFTP subsystem: %w", err)
	}
	go io.Copy(io.Discard, stderr)
	return sftp.NewClientPipe(stdout, stdin)
}

func (s *sftpSession) Close() {
	s.stop()
	s.session.Close()
	s.Client.Close()
}

func (s *sftpSession) resolve(name string) (string, error) {
	if name == "/~" || strings.HasPrefix(name, "/~/") {
		name = strings.TrimPrefix(name, "/")
	}
	if strings.HasPrefix(name, "/") {
		return path.Clean(name), nil
	}
	if s.home == "" {
		home, err := s.Getwd()
		if err != nil {
			return "", fmt.Errorf("resolve the SFTP home directory: %w", err)
		}
		s.home = home
	}
	if name == "~" || name == "" {
		return s.home, nil
	}
	return path.Join(s.home, strings.TrimPrefix(name, "~/")), nil
}

func sftpFileInfo(name string, info fs.FileInfo) *wshrpc.FileInfo {
	result := &wshrpc.FileInfo{Path: name, Dir: path.Dir(name), Name: path.Base(name), SupportsMkdir: true}
	if info == nil {
		result.NotFound = true
		return result
	}
	result.Size = info.Size()
	result.Mode = info.Mode()
	result.ModeStr = info.Mode().String()
	result.ModTime = info.ModTime().UnixMilli()
	result.IsDir = info.IsDir()
	result.ReadOnly = info.Mode().Perm()&0222 == 0
	if result.IsDir {
		result.Size = -1
	}
	if info.Mode()&fs.ModeSymlink == 0 {
		result.MimeType = fileutil.DetectMimeType(name, info, false)
	}
	return result
}

func (s *sftpSession) stat(name string) (*wshrpc.FileInfo, error) {
	info, err := s.Stat(name)
	if errors.Is(err, fs.ErrNotExist) {
		return sftpFileInfo(name, nil), nil
	}
	if err != nil {
		return nil, fmt.Errorf("stat SFTP path %q: %w", name, err)
	}
	result := sftpFileInfo(name, info)
	if result.MimeType == "" && info.Mode().IsRegular() {
		file, err := s.Open(name)
		if err == nil {
			defer file.Close()
			var buffer [512]byte
			n, _ := io.ReadFull(file, buffer[:])
			if n > 0 {
				mime := http.DetectContentType(buffer[:n])
				if mime != "application/octet-stream" {
					result.MimeType = mime
				}
			}
		}
	}
	return result, nil
}

func sftpStat(ctx context.Context, conn *connparse.Connection, parts ...string) (*wshrpc.FileInfo, error) {
	client, err := openSFTP(ctx, conn.Host)
	if err != nil {
		return nil, err
	}
	defer client.Close()
	name, err := client.resolve(conn.Path)
	if err != nil {
		return nil, err
	}
	for _, part := range parts {
		if path.IsAbs(part) || part == "~" || strings.HasPrefix(part, "~/") {
			name, err = client.resolve(part)
			if err != nil {
				return nil, err
			}
		} else {
			name = path.Join(name, part)
		}
	}
	return client.stat(name)
}

func sftpList(ctx context.Context, conn *connparse.Connection, opts *wshrpc.FileListOpts) ([]*wshrpc.FileInfo, error) {
	if opts != nil && opts.All {
		return nil, fmt.Errorf("recursive directory listings are not supported")
	}
	name, files, err := readSFTPDirectory(ctx, conn.Host, conn.Path)
	if err != nil {
		return nil, err
	}
	entries := make([]*wshrpc.FileInfo, 0, len(files))
	for _, file := range files {
		entries = append(entries, sftpFileInfo(path.Join(name, file.Name()), file))
	}
	return entries, nil
}

// ReadSSHDir implements directory enumeration for path completion.
func ReadSSHDir(ctx context.Context, host, dir string, limit int) ([]fs.DirEntry, error) {
	_, files, err := readSFTPDirectory(ctx, host, dir)
	if err != nil {
		return nil, err
	}
	if limit > 0 && limit < len(files) {
		files = files[:limit]
	}
	entries := make([]fs.DirEntry, 0, len(files))
	for _, file := range files {
		entries = append(entries, fs.FileInfoToDirEntry(file))
	}
	return entries, nil
}

func readSFTPDirectory(ctx context.Context, host, dir string) (string, []fs.FileInfo, error) {
	client, err := openSFTP(ctx, host)
	if err != nil {
		return "", nil, err
	}
	defer client.Close()
	name, err := client.resolve(dir)
	if err != nil {
		return "", nil, err
	}
	files, err := client.ReadDirContext(ctx, name)
	if err != nil {
		return "", nil, fmt.Errorf("read SFTP directory %q: %w", name, err)
	}
	slices.SortFunc(files, func(a, b fs.FileInfo) int { return strings.Compare(a.Name(), b.Name()) })
	return name, files, nil
}

func sftpListStream(ctx context.Context, conn *connparse.Connection, opts *wshrpc.FileListOpts) <-chan wshrpc.RespOrErrorUnion[wshrpc.CommandRemoteListEntriesRtnData] {
	ch := make(chan wshrpc.RespOrErrorUnion[wshrpc.CommandRemoteListEntriesRtnData], 1)
	go func() {
		defer close(ch)
		entries, err := sftpList(ctx, conn, opts)
		if err != nil {
			ch <- wshutil.RespErr[wshrpc.CommandRemoteListEntriesRtnData](err)
			return
		}
		for len(entries) > 0 {
			size := min(len(entries), wshrpc.DirChunkSize)
			packet := wshrpc.CommandRemoteListEntriesRtnData{FileInfo: entries[:size]}
			select {
			case ch <- wshrpc.RespOrErrorUnion[wshrpc.CommandRemoteListEntriesRtnData]{Response: packet}:
			case <-ctx.Done():
				return
			}
			entries = entries[size:]
		}
	}()
	return ch
}

type sftpReader struct {
	*sftp.File
	client *sftpSession
}

func (r *sftpReader) Close() error {
	err := r.File.Close()
	r.client.Close()
	return err
}

// OpenSFTPFile returns nil metadata for URLs served by the local or WSL file route.
func OpenSFTPFile(ctx context.Context, uri string) (io.ReadSeekCloser, *wshrpc.FileInfo, error) {
	conn, err := parseConnection(ctx, uri)
	if err != nil || !useSFTP(conn) {
		return nil, nil, err
	}
	return openSFTPFile(ctx, conn)
}

func openSFTPFile(ctx context.Context, conn *connparse.Connection) (io.ReadSeekCloser, *wshrpc.FileInfo, error) {
	client, err := openSFTP(ctx, conn.Host)
	if err != nil {
		return nil, nil, err
	}
	name, err := client.resolve(conn.Path)
	if err != nil {
		client.Close()
		return nil, nil, err
	}
	info, err := client.stat(name)
	if err != nil || info.NotFound || info.IsDir {
		client.Close()
		return nil, info, err
	}
	if !info.Mode.IsRegular() {
		client.Close()
		return nil, nil, fmt.Errorf("cannot read special file %q over SFTP", name)
	}
	file, err := client.Open(name)
	if err != nil {
		client.Close()
		return nil, nil, fmt.Errorf("open SFTP file %q: %w", name, err)
	}
	return &sftpReader{File: file, client: client}, info, nil
}

func sftpRead(ctx context.Context, conn *connparse.Connection, at *wshrpc.FileDataAt) (*wshrpc.FileData, error) {
	file, info, err := openSFTPFile(ctx, conn)
	if err != nil {
		return nil, err
	}
	if file == nil {
		return &wshrpc.FileData{Info: info}, nil
	}
	defer file.Close()
	var reader io.Reader = file
	if at != nil && at.Size > 0 {
		if _, err := file.Seek(at.Offset, io.SeekStart); err != nil {
			return nil, err
		}
		reader = io.LimitReader(file, int64(at.Size))
	}
	contents, err := io.ReadAll(reader)
	if err != nil {
		return nil, err
	}
	return &wshrpc.FileData{Info: info, Data64: base64.StdEncoding.EncodeToString(contents)}, nil
}

func sftpWrite(ctx context.Context, conn *connparse.Connection, data wshrpc.FileData, appendData bool) error {
	if data.At != nil && data.At.Offset != 0 {
		return fmt.Errorf("cannot specify a non-zero offset when replacing or appending a file")
	}
	if base64.StdEncoding.DecodedLen(len(data.Data64)) > RemoteFileTransferSizeLimit {
		return fmt.Errorf("file data exceeds transfer limit of %d bytes", RemoteFileTransferSizeLimit)
	}
	contents, err := base64.StdEncoding.DecodeString(data.Data64)
	if err != nil {
		return fmt.Errorf("decode file data: %w", err)
	}
	return withSFTPPath(ctx, conn, func(client *sftpSession, name string) error {
		flags := os.O_CREATE | os.O_WRONLY | os.O_TRUNC
		if appendData {
			flags = os.O_CREATE | os.O_WRONLY | os.O_APPEND
		}
		file, err := client.OpenFile(name, flags)
		if err != nil {
			return err
		}
		if appendData {
			if _, err := file.Seek(0, io.SeekEnd); err != nil {
				return errors.Join(err, file.Close())
			}
		}
		_, writeErr := file.Write(contents)
		return errors.Join(writeErr, file.Close())
	})
}

func withSFTPPath(ctx context.Context, conn *connparse.Connection, fn func(*sftpSession, string) error) error {
	client, err := openSFTP(ctx, conn.Host)
	if err != nil {
		return err
	}
	defer client.Close()
	name, err := client.resolve(conn.Path)
	if err != nil {
		return err
	}
	return fn(client, name)
}

func sftpMkdir(ctx context.Context, conn *connparse.Connection) error {
	return withSFTPPath(ctx, conn, func(client *sftpSession, name string) error {
		if _, err := client.Stat(name); err == nil {
			return fmt.Errorf("destination %q already exists", name)
		} else if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		return client.MkdirAll(name)
	})
}

func sftpDelete(ctx context.Context, conn *connparse.Connection, recursive bool) error {
	return withSFTPPath(ctx, conn, func(client *sftpSession, name string) error {
		return deleteSFTPPath(ctx, client, name, recursive)
	})
}

func deleteSFTPPath(ctx context.Context, client *sftpSession, name string, recursive bool) error {
	if name == "/" {
		return fmt.Errorf("cannot delete the SFTP root directory")
	}
	info, err := client.Lstat(name)
	if recursive && errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return client.Remove(name)
	}
	if !recursive {
		return client.RemoveDirectory(name)
	}
	children, err := client.ReadDirContext(ctx, name)
	if err != nil {
		return err
	}
	for _, child := range children {
		childName := child.Name()
		if childName == "." || childName == ".." || strings.Contains(childName, "/") {
			return fmt.Errorf("invalid SFTP directory entry %q", childName)
		}
		if err := deleteSFTPPath(ctx, client, path.Join(name, childName), true); err != nil {
			return err
		}
	}
	return client.RemoveDirectory(name)
}
