function field(text, key) {
  const result = text.match(new RegExp("^" + key + ":?\\s+(\\d+)", "m"));
  return result ? Number(result[1]) : null;
}

function guestCounters(output) {
  const sample = output.trim().split("\n");
  const cpu = sample[0]?.trim().split(/\s+/).slice(1, 9).map(Number);
  return {
    total: (cpu ?? []).reduce((sum, ticks) => sum + ticks, 0),
    idle: (cpu?.[3] ?? 0) + (cpu?.[4] ?? 0),
    memoryTotal: field(output, "MemTotal") * 1024,
    memoryAvailable: field(output, "MemAvailable") * 1024,
  };
}

export function createSystemActions({getContext, send}) {
  let previous;
  let hold;
  let parking;
  return {
    async "system-metrics"() {
      const {vm, runtime, config, disk, sessions, workspaces} = getContext();
      if (!vm || !runtime) throw new Error("Wait for Linux and LayerFS to start.");
      if (parking) throw new Error("Linux is paused.");
      const [guest, storage] = await Promise.all([
        vm.exec("sh", ["-ec", "head -1 /proc/stat; cat /proc/meminfo"], {timeout: 5_000}),
        navigator.storage.estimate(),
      ]);
      if (guest.exitCode !== 0) throw new Error("Could not read the Linux counters.");
      const current = guestCounters(guest.stdout);
      const changed = previous ? current.total - previous.total : 0;
      const idle = previous ? current.idle - previous.idle : 0;
      previous = current;
      const stats = vm.stats();
      const layerfs = runtime.stats();
      return {
        measuredAt: Date.now(), cpus: stats.cpus, configuredCpus: config.cpus,
        cpuPercent: changed > 0 ? Math.max(0, Math.min(100, 100 * (1 - idle / changed))) : null,
        memoryMiB: vm.memoryMiB, configuredMemoryMiB: config.memoryMiB,
        memoryTotal: current.memoryTotal, memoryAvailable: current.memoryAvailable,
        layerfsBytes: layerfs.memoryBytes, layerfsCap: layerfs.capBytes,
        originBytes: storage.usage ?? null, quotaBytes: storage.quota ?? null,
        diskBytes: disk.storedBytes ?? disk.memBytes ?? null, diskPersistent: disk.persistent,
        network: stats.net ? "Debian package mirror and guest loopback" : "Guest loopback",
        networkRx: stats.net?.rx ?? null, networkTx: stats.net?.tx ?? null,
        relayIn: stats.vsock?.bytesIn ?? null, relayOut: stats.vsock?.bytesOut ?? null,
        vsock: Boolean(vm.vsock), workspaceCount: workspaces.size, ptys: sessions.size,
        guestUptime: stats.uptimeMs, cached: false,
      };
    },

    async "system-opfs"() {
      const {storageRoot} = getContext();
      let bytes = 0;
      let files = 0;
      let visited = 0;
      let incomplete = false;
      const stack = [storageRoot];
      while (stack.length && visited <= 20_000) {
        const directory = stack.pop();
        for await (const item of directory.values()) {
          if (++visited > 20_000) {
            incomplete = true;
            break;
          }
          if (item.kind === "directory") stack.push(item);
          else {
            try {
              bytes += (await item.getFile()).size;
              files++;
            } catch (error) {
              if (!["NotFoundError", "NoModificationAllowedError"].includes(error.name)) throw error;
              incomplete = true;
            }
          }
        }
      }
      return {bytes, files, incomplete};
    },

    async "system-export-disk"() {
      const {vm, disk} = getContext();
      const frozen = await vm.exec("fsfreeze", ["--freeze", "/data"], {user: "root", timeout: 10_000});
      if (frozen.exitCode !== 0) throw new Error(frozen.stderr.trim() || "The guest data filesystem could not be frozen.");
      try {
        await disk.flush();
        const {parts, size} = await disk.exportParts();
        return {body: new Blob(parts).stream(), size};
      } finally {
        const thawed = await vm.exec("fsfreeze", ["--unfreeze", "/data"], {user: "root", timeout: 10_000});
        if (thawed.exitCode !== 0) throw new Error(thawed.stderr.trim() || "The guest data filesystem could not be thawed.");
      }
    },

    async "system-export-data"() {
      const {vm} = getContext();
      const mounted = await vm.exec("mountpoint", ["-q", "/data"], {timeout: 5_000});
      if (mounted.exitCode !== 0) throw new Error("The guest data filesystem is not mounted at /data.");
      const process = await vm.spawn("tar", ["-czf", "-", "-C", "/data", "."], {pty: false, user: "root"});
      const reader = process.stdout.getReader();
      const stderr = new Response(process.stderr).text();
      const body = new ReadableStream({
        async pull(controller) {
          const chunk = await reader.read();
          if (!chunk.done) return controller.enqueue(chunk.value);
          const result = await process.ended;
          reader.releaseLock();
          const error = await stderr;
          if (result.type !== "exit" || result.code !== 0) controller.error(new Error(error || "The guest archive failed."));
          else controller.close();
        },
        async cancel() {
          await process.close().catch(() => {});
          await reader.cancel().catch(() => {});
        },
      });
      return {body};
    },

    async "system-pause"() {
      if (parking) throw new Error("A pause is already in progress.");
      const {vm} = getContext();
      const ready = Promise.withResolvers();
      let entered = false;
      parking = vm.snapshot({
        dropCaches: false,
        commit() {},
        hold(_snapshot, signal) {
          entered = true;
          hold = Promise.withResolvers();
          signal.addEventListener("abort", () => hold?.resolve("continue"), {once: true});
          send("system-power", {state: "paused"});
          ready.resolve();
          return hold.promise;
        },
      }).catch(error => {
        if (!entered) ready.reject(error);
        else send("system-power", {state: "error", message: error.message});
      }).finally(() => {
        hold = undefined;
        parking = undefined;
      });
      return ready.promise;
    },

    async "system-resume"() {
      if (!hold) throw new Error("Linux is not paused.");
      hold.resolve("continue");
      await parking;
      send("system-power", {state: "running"});
    },
  };
}
