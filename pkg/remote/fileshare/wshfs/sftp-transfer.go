// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 使用 SFTP 会话、本地文件系统与 WSL 文件 RPC。
// [OUTPUT]: 在 SSH 文件端点之间复制文件或移动文件。
// [POS]: 跨端点移动先提交目标文件，再删除源文件。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

package wshfs

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wavetermdev/waveterm/pkg/remote/connparse"
	"github.com/wavetermdev/waveterm/pkg/wavebase"
	"github.com/wavetermdev/waveterm/pkg/wshrpc"
)

type transferPath struct {
	name string
	sftp *sftpSession
}

func openTransferPath(ctx context.Context, conn *connparse.Connection) (transferPath, error) {
	if !useSFTP(conn) {
		name, err := wavebase.ExpandHomeDir(conn.Path)
		return transferPath{name: filepath.Clean(name)}, err
	}
	client, err := openSFTP(ctx, conn.Host)
	if err != nil {
		return transferPath{}, err
	}
	name, err := client.resolve(conn.Path)
	if err != nil {
		client.Close()
		return transferPath{}, err
	}
	return transferPath{name: name, sftp: client}, nil
}

func (p transferPath) close() {
	if p.sftp != nil {
		p.sftp.Close()
	}
}

func (p transferPath) base() string {
	if p.sftp != nil {
		return path.Base(p.name)
	}
	return filepath.Base(p.name)
}

func (p transferPath) child(name string) transferPath {
	if p.sftp != nil {
		return transferPath{name: path.Join(p.name, name), sftp: p.sftp}
	}
	return transferPath{name: filepath.Join(p.name, name)}
}

func (p transferPath) read() (io.ReadCloser, error) {
	if p.sftp != nil {
		return p.sftp.Open(p.name)
	}
	return os.Open(p.name)
}

func (p transferPath) stat() (fs.FileInfo, error) {
	if p.sftp != nil {
		return p.sftp.Stat(p.name)
	}
	return os.Stat(p.name)
}

func (p transferPath) lstat() (fs.FileInfo, error) {
	if p.sftp != nil {
		return p.sftp.Lstat(p.name)
	}
	return os.Lstat(p.name)
}

func (p transferPath) remove() error {
	if p.sftp != nil {
		return p.sftp.Remove(p.name)
	}
	return os.Remove(p.name)
}

func (p transferPath) temporaryWriter() (transferPath, io.WriteCloser, error) {
	if p.sftp != nil {
		tmp := transferPath{name: path.Join(path.Dir(p.name), ".wave-copy-"+uuid.NewString()), sftp: p.sftp}
		file, err := p.sftp.OpenFile(tmp.name, os.O_CREATE|os.O_WRONLY|os.O_EXCL)
		return tmp, file, err
	}
	file, err := os.CreateTemp(filepath.Dir(p.name), ".wave-copy-*")
	if err != nil {
		return transferPath{}, nil, err
	}
	return transferPath{name: file.Name()}, file, nil
}

func (p transferPath) publish(tmp transferPath, mode fs.FileMode, overwrite bool) error {
	if p.sftp != nil {
		if err := p.sftp.Chmod(tmp.name, mode.Perm()); err != nil {
			return err
		}
		if overwrite {
			if _, ok := p.sftp.HasExtension("posix-rename@openssh.com"); ok {
				return p.sftp.PosixRename(tmp.name, p.name)
			}
		}
		return p.sftp.Rename(tmp.name, p.name)
	}
	if err := os.Chmod(tmp.name, mode.Perm()); err != nil {
		return err
	}
	if overwrite {
		return os.Rename(tmp.name, p.name)
	}
	return os.Link(tmp.name, p.name)
}

func copySFTPFile(ctx context.Context, src, dest transferPath, destHasSlash bool, opts *wshrpc.FileCopyOpts) error {
	srcInfo, err := src.stat()
	if err != nil {
		return err
	}
	if !srcInfo.Mode().IsRegular() {
		return fmt.Errorf("copy only supports regular files")
	}
	if srcInfo.Size() > RemoteFileTransferSizeLimit {
		return fmt.Errorf("file size exceeds transfer limit of %d bytes", RemoteFileTransferSizeLimit)
	}
	destInfo, err := dest.stat()
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if destHasSlash || (destInfo != nil && destInfo.IsDir()) {
		base := src.base()
		if dest.sftp == nil && (!filepath.IsLocal(base) || filepath.Base(base) != base) {
			return fmt.Errorf("file name %q is invalid for the local filesystem", base)
		}
		dest = dest.child(base)
	}
	if info, err := dest.lstat(); err == nil {
		if !opts.Overwrite {
			return fmt.Errorf(OverwriteRequiredError, dest.name)
		}
		if info.IsDir() {
			return fmt.Errorf("cannot replace directory %q with a file", dest.name)
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}

	in, err := src.read()
	if err != nil {
		return err
	}
	defer in.Close()
	tmp, out, err := dest.temporaryWriter()
	if err != nil {
		return err
	}
	defer tmp.remove()
	n, copyErr := io.Copy(out, io.LimitReader(in, RemoteFileTransferSizeLimit+1))
	if err := errors.Join(copyErr, out.Close()); err != nil {
		return err
	}
	if n > RemoteFileTransferSizeLimit {
		return fmt.Errorf("file size exceeds transfer limit of %d bytes", RemoteFileTransferSizeLimit)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return dest.publish(tmp, srcInfo.Mode(), opts.Overwrite)
}

func transferSFTP(ctx context.Context, src, dest *connparse.Connection, opts *wshrpc.FileCopyOpts, move, destHasSlash bool) error {
	if move && src.Host == dest.Host {
		return withSFTPPath(ctx, src, func(client *sftpSession, srcName string) error {
			destName, err := client.resolve(dest.Path)
			if err != nil {
				return err
			}
			if _, err := client.Lstat(destName); err == nil {
				return fmt.Errorf("destination %q already exists", destName)
			} else if !errors.Is(err, fs.ErrNotExist) {
				return err
			}
			return client.Rename(srcName, destName)
		})
	}
	if opts.Recursive || (opts.Overwrite && opts.Merge) {
		return fmt.Errorf("invalid copy flags for a file transfer")
	}
	timeout := DefaultTimeout
	if opts.Timeout > 0 {
		timeout = time.Duration(opts.Timeout) * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var err error
	if strings.HasPrefix(src.Host, "wsl://") || strings.HasPrefix(dest.Host, "wsl://") {
		err = transferSFTPWithWSL(ctx, src, dest, opts, destHasSlash)
	} else {
		err = copyBetweenFileHosts(ctx, src, dest, opts, destHasSlash)
	}
	if err != nil || !move {
		return err
	}
	if useSFTP(src) {
		return sftpDelete(ctx, src, false)
	}
	return delete_(src, false)
}

func copyBetweenFileHosts(ctx context.Context, src, dest *connparse.Connection, opts *wshrpc.FileCopyOpts, destHasSlash bool) error {
	source, err := openTransferPath(ctx, src)
	if err != nil {
		return err
	}
	defer source.close()
	if src.Host == dest.Host && source.sftp != nil {
		name, err := source.sftp.resolve(dest.Path)
		if err != nil {
			return err
		}
		return copySFTPFile(ctx, source, transferPath{name: name, sftp: source.sftp}, destHasSlash, opts)
	}
	target, err := openTransferPath(ctx, dest)
	if err != nil {
		return err
	}
	defer target.close()
	return copySFTPFile(ctx, source, target, destHasSlash, opts)
}

func transferSFTPWithWSL(ctx context.Context, src, dest *connparse.Connection, opts *wshrpc.FileCopyOpts, destHasSlash bool) error {
	dir, err := os.MkdirTemp("", "wave-file-copy-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)

	// 使用本地私有目录衔接 WSL 的文件 RPC 和 SSH 的 SFTP。
	base := path.Base(src.Path)
	if !filepath.IsLocal(base) || filepath.Base(base) != base {
		return fmt.Errorf("file name %q is invalid for the local filesystem", base)
	}
	tmp := &connparse.Connection{Scheme: connparse.ConnectionTypeWsh, Host: wshrpc.LocalConnName,
		Path: filepath.ToSlash(filepath.Join(dir, base))}
	if strings.HasPrefix(src.Host, "wsl://") {
		if _, err := copyInternal(src, tmp, opts); err != nil {
			return err
		}
		return copyBetweenFileHosts(ctx, tmp, dest, opts, destHasSlash)
	}
	if err := copyBetweenFileHosts(ctx, src, tmp, opts, false); err != nil {
		return err
	}
	if destHasSlash && !strings.HasSuffix(dest.Path, "/") {
		destCopy := *dest
		destCopy.Path += "/"
		dest = &destCopy
	}
	_, err = copyInternal(tmp, dest, opts)
	return err
}
