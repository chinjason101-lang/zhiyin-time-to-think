// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0
// Windows PowerShell 5.1 and PowerShell 7. Keep syntax compatible with the inbox C# compiler.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

namespace Zhiyin {
    // The share mode omits FILE_SHARE_DELETE. Pin each ancestor while writing below it.
    // OPEN_REPARSE_POINT lets us inspect a junction itself without opening its target.
    internal sealed class DirectoryPin : IDisposable {
        [StructLayout(LayoutKind.Sequential)]
        private struct FileInfo {
            public uint Attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
            public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFile(string path, uint access, FileShare share,
            IntPtr security, FileMode mode, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateDirectory(string path, IntPtr security);

        private readonly SafeFileHandle handle;
        internal readonly string Id;

        internal DirectoryPin(string path, bool create) {
            if (create && !CreateDirectory(path, IntPtr.Zero))
                throw new IOException("Cannot exclusively create " + path, new Win32Exception());
            // Attribute-only access does not enforce delete sharing on Windows.
            const uint ListDirectory = 1, ReadAttributes = 0x80, BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000;
            handle = CreateFile(path, ListDirectory | ReadAttributes, FileShare.ReadWrite, IntPtr.Zero,
                FileMode.Open, BackupSemantics | OpenReparsePoint, IntPtr.Zero);
            try {
                FileInfo info;
                if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info))
                    throw new IOException("Cannot pin " + path, new Win32Exception());
                var flags = FileAttributes.Directory | FileAttributes.ReparsePoint;
                if (((FileAttributes)info.Attributes & flags) != FileAttributes.Directory)
                    throw new IOException("Expected a physical directory: " + path);
                if (create && Directory.GetFileSystemEntries(path).Length != 0)
                    throw new IOException("New directory already occupied: " + path);
                Id = String.Format("{0:X8}-{1:X8}{2:X8}", info.Volume, info.IndexHigh, info.IndexLow);
            } catch { handle.Dispose(); throw; }
        }

        public void Dispose() { handle.Dispose(); }
    }

    public sealed class Deployment : IDisposable {
        private readonly string stage, destination;
        private DirectoryPin plugins, parent, current;
        private readonly Dictionary<string, string> manifest =
            new Dictionary<string, string>(StringComparer.Ordinal);

        public string DirectoryId { get; private set; }
        public int EntryCount { get { return manifest.Count; } }
        public bool Moved { get; private set; }

        public Deployment(string stagePath, string finalPath) {
            stage = Path.GetFullPath(stagePath);
            destination = Path.GetFullPath(finalPath);
            string root = Path.GetDirectoryName(destination);
            if (!String.Equals(root, Path.GetDirectoryName(stage), StringComparison.OrdinalIgnoreCase))
                throw new IOException("Staging must use the destination's parent directory.");
            try {
                string outer = Path.GetDirectoryName(root);
                Directory.CreateDirectory(outer);
                plugins = new DirectoryPin(outer, false);
                Directory.CreateDirectory(root);
                parent = new DirectoryPin(root, false);
                current = new DirectoryPin(stage, true);
                DirectoryId = current.Id;
            } catch { Dispose(); throw; }
        }

        private static string Digest(string path) {
            using (var stream = File.OpenRead(path))
            using (var sha = SHA256.Create())
                return Convert.ToBase64String(sha.ComputeHash(stream));
        }

        private static bool IsDirectory(string path) {
            FileAttributes attrs = File.GetAttributes(path);
            if ((attrs & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Unexpected reparse point: " + path);
            return (attrs & FileAttributes.Directory) != 0;
        }

        // plugin/ already includes the release notices and licenses. Each destination
        // is created exactly once. Never merge, truncate, or delete an occupied path.
        public void CopyPayload(string source) {
            if (!IsDirectory(source)) throw new IOException("Missing plugin source.");
            CopyTree(source, "");
        }

        private void CopyTree(string source, string relative) {
            foreach (string entry in Directory.GetFileSystemEntries(source)) {
                string key = Path.Combine(relative, Path.GetFileName(entry));
                string output = Path.Combine(stage, key);
                if (IsDirectory(entry)) {
                    manifest.Add(key, null);
                    using (new DirectoryPin(output, true)) { CopyTree(entry, key); }
                } else {
                    manifest.Add(key, Digest(entry));
                    File.Copy(entry, output, false);
                }
            }
        }

        private int CheckTree(string directory, string relative) {
            int count = 0;
            foreach (string entry in Directory.GetFileSystemEntries(directory)) {
                string key = Path.Combine(relative, Path.GetFileName(entry));
                string digest;
                if (!manifest.TryGetValue(key, out digest) || IsDirectory(entry) != (digest == null))
                    throw new IOException("Unexpected deployment entry: " + entry);
                if (digest == null) {
                    using (new DirectoryPin(entry, false)) { count += CheckTree(entry, key); }
                } else if (!String.Equals(Digest(entry), digest, StringComparison.Ordinal)) {
                    throw new IOException("Modified deployment file: " + entry);
                }
                count++;
            }
            return count;
        }

        public void Verify() {
            string path = Moved ? destination : stage;
            using (var check = new DirectoryPin(path, false)) {
                if (check.Id != DirectoryId) throw new IOException("Deployment directory changed: " + path);
                if (manifest.Count == 0 || CheckTree(path, "") != manifest.Count)
                    throw new IOException("Incomplete deployment tree: " + path);
            }
        }

        public void Publish() {
            Verify();
            // Windows requires releasing the rename guard for this move. Never write
            // through either pathname in this interval. Re-pin and compare the file ID.
            current.Dispose();
            Directory.Move(stage, destination);
            Moved = true;
            current = new DirectoryPin(destination, false);
            Verify();
        }

        public void Dispose() {
            if (current != null) current.Dispose();
            if (parent != null) parent.Dispose();
            if (plugins != null) plugins.Dispose();
        }
    }
}
