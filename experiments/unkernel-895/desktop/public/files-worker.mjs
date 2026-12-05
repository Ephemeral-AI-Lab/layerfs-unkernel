const CHUNK = 64 * 1024;
const DIFF_LIMIT = 48 * 1024;
const PAGE = 128;
const UPLOAD_PREFIX = ".layerfs-transfer-";
const UPLOAD_NAME = /^\.layerfs-transfer-[a-f0-9-]{36}$/;
const decoder = new TextDecoder("utf-8", {fatal: true});

// Stock Debian perl-base. Directory handles pin each step and O_NOFOLLOW
// keeps a Workspace symlink (including one changed by a shell) out of the host UI.
const PROGRAM = String.raw`
use strict;
use warnings;
use Fcntl qw(O_RDONLY O_WRONLY O_DIRECTORY O_NOFOLLOW O_NONBLOCK O_CREAT O_EXCL S_ISREG S_ISDIR S_ISLNK);
use Errno qw(ENOENT);
binmode STDIN;
binmode STDOUT;
my ($action, $root, $rel, @args) = @ARGV;
my $stage;
END { unlink($stage) if defined($stage); }
$SIG{HUP} = $SIG{TERM} = $SIG{INT} = sub { die "Transfer interrupted\n"; };

sub fail { die "$_[0]\n"; }
sub fdpath { return "/proc/self/fd/" . fileno($_[0]); }
sub directory {
  my ($parts, $optional) = @_;
  sysopen(my $fd, $root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    or fail("Cannot open Workspace mount: $!");
  for my $part (@$parts) {
    unless (sysopen(my $next, fdpath($fd) . "/" . $part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {
      return if $optional && $! == ENOENT;
      fail("Cannot open Workspace directory: $!");
    } else { $fd = $next; }
  }
  return $fd;
}
sub write_all {
  my ($file, $data) = @_;
  my $offset = 0;
  while ($offset < length($data)) {
    my $count = syswrite($file, $data, length($data) - $offset, $offset);
    defined($count) && $count > 0 or fail("Cannot write file: $!");
    $offset += $count;
  }
}
sub copy_bytes {
  my ($input, $output, $remaining) = @_;
  while ($remaining > 0) {
    my $want = $remaining < 65536 ? $remaining : 65536;
    my $read = sysread($input, my $data, $want);
    defined($read) or fail("Cannot read file: $!");
    $read > 0 or fail("File ended before its declared size");
    write_all($output, $data);
    $remaining -= $read;
  }
}
sub kind {
  return S_ISDIR($_[0]) ? "directory" : S_ISREG($_[0]) ? "file" : S_ISLNK($_[0]) ? "link" : "other";
}
my @parts = length($rel) ? split("/", $rel, -1) : ();
for my $part (@parts) {
  length($part) && $part ne "." && $part ne ".."
    or fail("Path must stay inside the Workspace");
}

if ($action eq "list") {
  my ($offset, $limit) = @args;
  my $fd = directory(\@parts);
  my $parent = fdpath($fd);
  opendir(my $dir, $parent) or fail("Cannot list directory: $!");
  my ($seen, $found, $more) = (0,0,0);
  while (defined(my $name = readdir($dir))) {
    next if $name eq "." || $name eq ".." || $name =~ /^\.layerfs-transfer-[a-f0-9-]{36}$/;
    next if $seen++ < $offset;
    if ($found == $limit) { $more = 1; last; }
    my @st = lstat("$parent/$name");
    next unless @st;
    print join("\0", $name, kind($st[2]), $st[7], $st[9], $st[2] & 07777), "\0";
    $found++;
  }
  print "\0", ($more ? $seen - 1 : ""), "\0";
  exit;
}

my $name = pop(@parts);
defined($name) or fail("Select a file inside the Workspace");
my $parent = directory(\@parts, $action eq "compare");
unless (defined $parent) { write_all(\*STDOUT, "missing\0"); exit; }
my $path = fdpath($parent) . "/" . $name;

if ($action eq "upload") {
  my ($stage_name, $size) = @args;
  my $temp = fdpath($parent) . "/" . $stage_name;
  sysopen(my $file, $temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600)
    or fail("Cannot prepare upload: $!");
  $stage = $temp;
  copy_bytes(\*STDIN, $file, $size);
  my $eof = sysread(STDIN, my $excess, 1);
  defined($eof) && $eof == 0 or fail("Upload size changed");
  chmod(0644, $file) or fail("Cannot set upload permissions: $!");
  close($file) or fail("Cannot finish writing file: $!");
  link($temp, $path) or fail("Cannot save $name: $!");
  unlink($temp) or fail("Upload saved, but its temporary name could not be removed: $!");
  undef $stage;
  exit;
}

my @entry = lstat($path);
unless (@entry) {
  if ($action eq "compare" && $! == ENOENT) { write_all(\*STDOUT, "missing\0"); exit; }
  fail("Cannot inspect file: $!");
}
if ($action eq "compare" && !S_ISREG($entry[2])) {
  write_all(\*STDOUT, join("\0", kind($entry[2]), $entry[7], $entry[2] & 07777) . "\0");
  exit;
}
sysopen(my $file, $path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  or fail("Cannot open file: $!");
my @st = stat($file);
@st && S_ISREG($st[2]) or fail("Choose a regular file");
my ($size, $mode) = ($st[7], $st[2] & 07777);
if ($action eq "compare") {
  my ($max) = @args;
  write_all(\*STDOUT, join("\0", "file", $size, $mode) . "\0");
  copy_bytes($file, \*STDOUT, $size) if $size <= $max;
} elsif ($action eq "download") {
  write_all(\*STDOUT, pack("Q>", $size));
  copy_bytes($file, \*STDOUT, $size);
} else {
  fail("Unknown Files operation");
}
`;

function validPath(path, opts = {}) {
  if (typeof path !== "string" || path.length > 4096 || path.includes("\0")) {
    throw new Error("Enter a valid Workspace path.");
  }
  if (!path && opts.root) return path;
  if (path.split("/").some(part => !part || part === "." || part === ".." || UPLOAD_NAME.test(part))) {
    throw new Error("Choose a path inside the Workspace.");
  }
  return path;
}

function decodeRecords(bytes) {
  const result = [];
  let start = 0;
  for (let end = 0; end < bytes.length; end++) {
    if (bytes[end] !== 0) continue;
    let text;
    try { text = decoder.decode(bytes.subarray(start, end)); }
    catch { throw new Error("The Workspace contains a filename that is not UTF-8."); }
    result.push(text);
    start = end + 1;
  }
  return result;
}

async function limitedText(stream) {
  const reader = stream.getReader();
  let text = "";
  const decode = new TextDecoder();
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) return (text + decode.decode()).trim();
      text = (text + decode.decode(value, {stream: true})).slice(0, 4096);
    }
  } finally {
    reader.releaseLock();
  }
}

function makePipe(proc) {
  const stderr = limitedText(proc.stderr);
  stderr.catch(() => {});
  return async () => {
    const [result, error] = await Promise.all([proc.ended, stderr]);
    if (result.type !== "exit" || result.code !== 0) {
      throw new Error(error || "The guest interrupted the transfer.");
    }
  };
}

function foundOrNull(error) {
  if (["NotFound", "NoSuchPath", "NoFile", "MissingPath"].includes(error.code)) return null;
  throw error;
}

function baseArgs(slot, status, path) {
  return {
    project: slot.project,
    branch: slot.branch,
    ...(status.base || status.baseLayer ? {commit: status.base ?? status.baseLayer} : {}),
    path: "/" + path,
  };
}

function currentFile(bytes) {
  const indexes = [];
  for (let i = 0; i < Math.min(128, bytes.length) && indexes.length < 3; i++) {
    if (bytes[i] === 0) indexes.push(i);
  }
  const kind = decoder.decode(bytes.subarray(0, indexes[0]));
  if (kind === "missing") return null;
  const size = Number(decoder.decode(bytes.subarray(indexes[0] + 1, indexes[1])));
  const mode = Number(decoder.decode(bytes.subarray(indexes[1] + 1, indexes[2])));
  if (kind !== "file" || size > DIFF_LIMIT) return {kind, size, mode};
  try {
    const data = bytes.subarray(indexes[2] + 1);
    return {kind, size, mode, text: data.includes(0) ? null : decoder.decode(data)};
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return {kind, size, mode, text: null};
  }
}

export function createFilesActions({getContext, workspaceFor, LayerfsRefusal}) {
  const transfers = new Map();
  const conflicts = new WeakMap();

  async function context(fields) {
    const ctx = getContext();
    if (!ctx.vm || !ctx.api) throw new Error("Wait for the Workspace to mount.");
    const slot = workspaceFor(fields);
    await slot.ready;
    if (slot.unmounting) throw new LayerfsRefusal("Busy", "The Workspace is unmounting.");
    return {...ctx, slot};
  }

  async function exec(vm, slot, action, path, args, maxBuffer) {
    const result = await vm.exec("perl", ["-e", PROGRAM, "--", action, slot.target, path, ...args], {
      encoding: "buffer", maxBuffer, timeout: 12_000, user: "root",
    });
    if (result.exitCode !== 0) {
      throw new Error(new TextDecoder().decode(result.stderr).trim() || "The guest could not read this path.");
    }
    return result.stdout;
  }

  function release(job) {
    if (transfers.get(job.id) !== job) return;
    clearTimeout(job.timer);
    if (job.slot) job.slot.fileUploads--;
    transfers.delete(job.id);
  }

  async function cancel(job) {
    if (job.finishing) return await job.finishing;
    job.cancelled = true;
    if (job.starting) return;
    job.cancelTask ??= (async () => {
      try {
        if (job.proc) {
          job.proc.kill("SIGTERM");
          if (job.writer) {
            // Give Perl's signal handler a chance to unlink the staging name
            // while its directory descriptor and output readers still live.
            let timer;
            try {
              await Promise.race([job.proc.ended, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
            } finally { clearTimeout(timer); }
          }
          await job.proc.close();
        }
      } finally {
        release(job);
      }
    })();
    await job.cancelTask;
  }

  function transferTimer(job) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => { void cancel(job).catch(() => {}); }, 90_000);
  }

  async function startTransfer(id, fields, path, direction, size) {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id) || transfers.has(id)) {
      throw new Error("Invalid or duplicate transfer.");
    }
    if (transfers.size >= 6) throw new Error("Finish an active transfer before starting another.");
    validPath(path);
    if (direction === "upload" && (!Number.isSafeInteger(size) || size < 0)) {
      throw new Error("The browser could not read the upload size.");
    }
    const job = {id, direction, size, bytes: 0, starting: true};
    transfers.set(id, job);
    transferTimer(job);
    try {
      const {vm, slot} = await context(fields);
      if (job.cancelled) throw new DOMException("Transfer canceled", "AbortError");
      if (direction === "upload") {
        if (slot.fileChanges) throw new LayerfsRefusal("Busy", "Wait for the Workspace operation to finish.");
        job.slot = slot;
        slot.fileUploads = (slot.fileUploads ?? 0) + 1;
      }
      job.proc = await vm.spawn("perl", ["-e", PROGRAM, "--", direction, slot.target, path,
        ...(direction === "upload" ? [UPLOAD_PREFIX + id, String(size)] : [])], {
        pty: false, user: "root", timeout: 15_000,
      });
      job.finish = makePipe(job.proc);
      job.starting = false;
      if (direction === "upload") {
        job.stdout = limitedText(job.proc.stdout);
        job.stdout.catch(() => {});
        job.writer = job.proc.stdin.getWriter();
        if (job.cancelled) throw new DOMException("Transfer canceled", "AbortError");
        return {size};
      }
      if (job.cancelled) throw new DOMException("Transfer canceled", "AbortError");
      job.reader = job.proc.stdout.getReader();
      await job.proc.stdin.close();
      const head = await readExactly(job, 8);
      job.size = Number(new DataView(head.buffer).getBigUint64(0));
      if (!Number.isSafeInteger(job.size)) throw new Error("The file is too large for this browser.");
      return {size: job.size};
    } catch (error) {
      job.starting = false;
      await cancel(job).catch(() => {});
      throw error;
    }
  }

  async function readExactly(job, count) {
    const data = new Uint8Array(count);
    let offset = 0;
    while (offset < count) {
      if (!job.tail?.length) {
        const part = await job.reader.read();
        if (part.done) {
          await job.finish();
          throw new Error("The guest closed the file before its declared size.");
        }
        job.tail = part.value;
      }
      const take = Math.min(job.tail.length, count - offset);
      data.set(job.tail.subarray(0, take), offset);
      job.tail = job.tail.subarray(take);
      offset += take;
    }
    return data;
  }

  async function withTransfer(id, direction, operation) {
    const job = transfers.get(id);
    if (!job || job.direction !== direction || job.cancelled || (!job.writer && !job.reader)) {
      throw new Error("This transfer has ended.");
    }
    if (job.busy) throw new Error("Wait for the current transfer chunk.");
    job.busy = true;
    transferTimer(job);
    try {
      return await operation(job);
    } catch (error) {
      await cancel(job).catch(() => {});
      throw error;
    } finally {
      job.busy = false;
    }
  }

  async function changeWorkspace(fields, action, message) {
    const {api, slot} = await context(fields);
    if (slot.fileUploads || slot.fileChanges) {
      throw new LayerfsRefusal("Busy", "Wait for the Workspace operation to finish.");
    }
    if (action === "commit" && (typeof message !== "string" || !message.trim() || message.length > 250)) {
      throw new Error("Enter a Commit message of 1 to 250 characters.");
    }
    slot.fileChanges = true;
    try {
      const result = await api[action]({name: slot.name, ...(action === "commit" ? {message: message.trim()} : {})});
      conflicts.delete(slot);
      return result;
    } catch (error) {
      if (error.code === "Conflict") conflicts.set(slot, error.detail);
      throw error;
    } finally {
      slot.fileChanges = false;
    }
  }

  return {
    async "files-list"(fields, rel, offset = 0) {
      validPath(rel, {root: true});
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid directory page.");
      const {vm, slot} = await context(fields);
      const records = decodeRecords(await exec(vm, slot, "list", rel, [String(offset), String(PAGE)], CHUNK));
      const continuation = records.at(-1);
      const items = [];
      for (let i = 0; i < records.length - 2; i += 5) {
        const [name, kind, size, modified, mode] = records.slice(i, i + 5);
        items.push({name, kind, size: Number(size), modified: Number(modified) * 1000, mode: Number(mode)});
      }
      return {items, next: continuation ? Number(continuation) : null};
    },

    async "files-review"(fields) {
      const {api, slot} = await context(fields);
      return {status: await api.status({name: slot.name}), conflict: conflicts.get(slot) ?? null};
    },

    async "files-history"(fields, {at, after} = {}) {
      const {api, slot} = await context(fields);
      return api.storeCall("commit.list", {project: slot.project, branch: slot.branch, limit: 20, at, after});
    },

    async "files-published-diff"(fields, commit) {
      if (typeof commit !== "string" || !/^[a-f0-9]{64,66}$/.test(commit)) throw new Error("Invalid Commit reference.");
      const {api, slot} = await context(fields);
      return api.storeCall("commit.diff", {project: slot.project, ref: commit, hunks: true, limit: 24});
    },

    async "files-diff"(fields, rel) {
      validPath(rel);
      const {api, vm, slot} = await context(fields);
      const status = await api.status({name: slot.name});
      const args = baseArgs(slot, status, rel);
      const [stat, bytes] = await Promise.all([
        api.storeCall("file.stat", args).catch(foundOrNull),
        exec(vm, slot, "compare", rel, [String(DIFF_LIMIT)], CHUNK),
      ]);
      const current = currentFile(bytes);
      if (!stat) return {current, base: null, at: args.commit};
      const kind = {dir: "directory", symlink: "link"}[stat.type] ?? stat.type;
      const base = {kind, size: stat.size, mode: stat.mode};
      if (base.kind === "file" && base.size <= DIFF_LIMIT) {
        const saved = await api.storeCall("file.read", {...args, binary: true});
        base.text = saved.binary || saved.truncated ? null : saved.text;
      }
      return {base, current, at: args.commit};
    },

    async "files-upload-open"(id, fields, rel, size) {
      return startTransfer(id, fields, rel, "upload", size);
    },

    async "files-upload-write"(id, bytes) {
      if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > CHUNK) throw new Error("Invalid upload chunk.");
      return withTransfer(id, "upload", async job => {
        if (job.bytes + bytes.byteLength > job.size) throw new Error("The browser supplied more bytes than requested.");
        await job.writer.write(bytes);
        job.bytes += bytes.byteLength;
      });
    },

    async "files-upload-close"(id) {
      return withTransfer(id, "upload", async job => {
        if (job.bytes !== job.size) throw new Error("The file did not finish uploading.");
        job.finishing = (async () => {
          try {
            await job.writer.close();
            await job.stdout;
            await job.finish();
          } finally {
            release(job);
          }
        })();
        await job.finishing;
      });
    },

    async "files-download-open"(id, fields, rel) {
      return startTransfer(id, fields, rel, "download");
    },

    async "files-download-read"(id) {
      return withTransfer(id, "download", async job => {
        const count = Math.min(CHUNK, job.size - job.bytes);
        if (!count) {
          const end = await job.reader.read();
          if (job.tail?.length || !end.done) throw new Error("The guest sent extra bytes.");
          await job.finish();
          release(job);
          return null;
        }
        const bytes = await readExactly(job, count);
        job.bytes += bytes.byteLength;
        return bytes;
      });
    },

    async "files-transfer-cancel"(id) {
      const job = transfers.get(id);
      if (job) await cancel(job);
    },

    async "files-commit"(fields, message) { return changeWorkspace(fields, "commit", message); },
    async "files-update"(fields) { return changeWorkspace(fields, "update"); },
  };
}
