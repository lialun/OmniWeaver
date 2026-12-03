# Dynamic JavaScript/TypeScript runtime

Generic package: code, JSON input/output, an opaque workspace identity, resource limits and registered host capabilities. It has no database, source, message, checkpoint or scheduling concepts. `compile` prepares JavaScript plus dependency requirements; `createNodeRuntime(...).execute` resolves/install-locks dependencies in isolation, reuses artifacts and runs the entry. The default export receives the context produced by a trusted `contextFactory`.

```ts
const runtime = createNodeRuntime({
  root: '/srv/dynamic-runtime',
  installConnect,
});
const prepared = await compile(code, contract, {
  dependencies: { lodash: '4.17.21' },
});
const output = await runtime.execute({
  prepared,
  input: { value: 1 },
  contextFactory: '(input, call) => ({input, call})',
  workspaceId: 'opaque-id',
  capabilities: { 'example.read': read },
  connect,
});
```

`connect` is a host function that resolves, validates and pins destination IPs before opening a socket. It is never passed into the guest. Omit it to deny execution-time network. `installConnect` grants network only during dependency installation; installation never mounts input, business capabilities or the persistent workspace. All npm package names are permitted, including native modules and lifecycle scripts, subject to the same containment and limits. Literal imports automatically record package roots; explicit dependency versions are preferred. Dynamic names must be declared in `dependencies`. No host npm install runs on submitted code.

`compile` also accepts caller-supplied `modules: Record<string,string>`. Each module is type-checked in its own scope and bundled with the entry, preserving named imports and aliases. The source-size limit covers the entry and all supplied modules together. Their actual dependency imports remain external guest dependencies; bundling never resolves imports against host files. Module changes change the prepared artifact hash.

The runtime caches dependency locks by image and dependency requirements. Jobs sharing one npm-backed artifact wait for its installation/execution lock within their execution deadlines; cancelling a waiter does not release another job’s artifact. Source workspace locks remain independent and exclusive. Evicting a code artifact does not discard its lock; subsequent installations use `npm ci`. Installation artifacts are read-only during execution. Node builtins, files and child processes belong to the guest, not the host. Native packages may require unsupported syscalls or ignore proxy variables; such clients fail rather than gain direct egress. HTTP(S), fetch and proxy-aware SDKs use an in-guest proxy connected to a host Unix socket. Direct guest network is disabled. Credentials stay in application-owned capability handlers; importing a package does not authorize it to read host secrets.

Workspace, artifact and dependency-installation locks record the owner's PID, process start ticks and kernel boot identity. Reusing a PID after restart cannot impersonate the old owner. Legacy PID-only locks are reclaimed only when the process is absent or a conservative process-start check proves the lock predates that process; ambiguous live owners remain protected. Associated containers are stopped before reclaiming a mounted filesystem.

The isolated installer explicitly enables dependency lifecycle scripts with npm's `dangerously-allow-all-scripts` option, so npm's package approval defaults do not introduce a second approval workflow. This option is used only inside the gVisor container, with the same time, memory, process, filesystem and network limits; it is never used for host installation. See [npm's configuration reference](https://docs.npmjs.com/cli/v11/using-npm/config/#dangerously-allow-all-scripts).

## Supported execution host

The egress proxy distinguishes a refused destination (403) from DNS/connection failures (502), for ordinary HTTP and CONNECT tunnels. Malformed and credential-bearing targets remain rejected before connection. An upstream proxy's authorization refusal remains denied; its timeout, throttling and gateway failures remain transport failures. These classifications allow a client's existing retry policy to recognize transient failures within the execution deadline. They do not switch proxy routes or replay guest code.

`SANDBOX_PROCESS_FAILED` retains its stable error code and includes only the trusted installation/execution phase and process exit code or signal. Installation may also include a finite allowlisted npm error code such as ENOENT or EUSAGE. The bootstrap and host retain only bounded tails while extracting that code; raw guest stdout/stderr, command arguments and host paths are not included. This distinguishes an installer failure from a failed running guest without exposing its output; it does not trigger an automatic replay of guest code.

Execution requires Linux, Docker with the `runsc` runtime registered, and a locally built guest image. **Local macOS development is supported through Docker Desktop**: `npm run dev:server` starts the Compose Linux backend with hot reload, a private Unix-only daemon and runsc. The normal Compose application uses the same setup. The trusted backend container needs `privileged` and the host cgroup namespace to manage its inner daemon and bounded filesystems; submitted jobs remain non-root, unprivileged gVisor containers. No outer Docker socket is mounted. Docker Desktop supplies the Linux VM; the Mac does not need root, runsc or mount utilities installed.

For a direct Linux installation instead of Compose, install gVisor using its [official guide](https://gvisor.dev/docs/user_guide/install/) and configure its `runtimeArgs` with `--host-uds=open` so the two explicitly mounted capability/proxy sockets can be opened. Verify `docker run --rm --runtime=runsc hello-world`. Current gVisor releases include sidecar binaries; install the complete package/tarball, not only `runsc`.

```sh
docker build -f packages/runtime/Dockerfile -t omniweaver-executor:node24 packages/runtime
# Run the trusted application on this same Linux host, with Docker access and
# permission to create/mount loopback filesystems (the current local runner requires root).
RUNTIME_DATA_DIR=/srv/omniweaver/runtime npm run dev --workspace @omniweaver/server
RUNTIME_SMOKE=1 node --test packages/runtime/tests/gvisor-smoke.test.ts
```

The host needs `mkfs.ext4`, `mount`, `umount`, `findmnt` and `losetup` (e2fsprogs/util-linux). The data root must be private to its owner (`0700`). Default image tag: `omniweaver-executor:node24`, overridden by `RUNTIME_IMAGE`; it is resolved to an immutable image ID. The image and runner are trusted deployment inputs. Updating an image changes the artifact/lock identity.

Compose builds the guest image inside its private daemon before the API first starts, then reuses it while the trusted Dockerfile and `NODE_IMAGE` are unchanged. Warm restarts do not query the registry. Image layers and workspaces survive container restarts in separate named volumes. `NODE_IMAGE` configures the base for both the backend and default executor; rebuilding the backend is required after changing it. Bind-mounted server/package sources reload in development; use `npm run dev:server -- --build` after changing host dependencies or image build inputs. `npm run test:local-server` validates actual API/collection/report execution, registry-independent warm restart and persistence in an isolated Compose project, without production data or `.env`. Running the Node backend directly on an unsupported host still fails closed, without a host-Node, ordinary-container or automatic QuickJS fallback.

## Limits and storage

Each container uses gVisor, a read-only root, a non-root guest user, no Linux capabilities, no new privileges, no direct network, private IPC, PID/CPU/memory/swap limits, bounded temporary files and network traffic. A host timer plus a detached trusted watchdog removes the entire container on timeout, cancellation or application failure. Docker logging is disabled; stdout/stderr are discarded. Input stays in host memory and crosses the Unix socket only after installation; secret input is never written to a host input file. Logs/stdout never become a host command or protocol response. Only bounded JSON crosses the capability socket; errors from unmarked host exceptions are hidden.

Persistent files live at `/work/{workspaceId}`. Only that individual filesystem is mounted. A fixed-size ext4 image enforces **cumulative** capacity across executions, including failed jobs; directories are not merely checked after writing. Source previews omit `workspaceId` and get disposable bounded tmpfs storage. The runtime serializes access to a workspace, reclaims stale process locks only after stopping associated containers, and provides `clearWorkspace(id)`. It does not infer checkpoints or transactions. The source layer owns identifiers, scheduling and deletion policy.

Loop devices are attached separately before mounting and marked for automatic cleanup after mounting. This avoids a writable loop-device handle held by older libmount during a combined `mount -o loop`, which can fail with `EBUSY` on newer kernels (observed with Kiri Linux 6.18 and util-linux 2.38). A container health check alone does not verify writable workspace mounts; use the real gVisor smoke test to check execution and persistence.

Defaults: 60s, 256 MiB memory, 1 CPU, 64 processes, 128 MiB persistent workspace and 128 MiB native egress per execution. Callers can provide positive integer limits. Dependency artifacts each have a 512 MiB filesystem by default; up to 16 completed artifacts are retained. Dependency locks persist separately. These are per-job/per-workspace limits, not a multi-tenant host admission or total-storage quota system.

The default registered-capability budget is 200 calls per execution. Exhausting it returns `CALL_LIMIT`; requesting an unregistered capability returns `CAPABILITY_DENIED`. These errors do not grant more calls or capabilities. Batch domain work in the caller's dynamic artifact when a complete execution exceeds its budget.

For a reproducible real smoke on a development machine with Docker (including macOS), run `npm run test:runtime:gvisor`. It builds a disposable privileged **trusted Linux test host**, starts its own Unix-only Docker daemon and runs the unprivileged gVisor executor inside it. It copies only runtime sources and package manifests, with no host bind mounts, Docker socket, environment secrets or production data. The test container and anonymous Docker volume are removed afterwards. This is a test harness, not an automatic production execution fallback.

For fixture-only installation diagnostics, set `RUNTIME_SMOKE_DEBUG=1`; it enables console output only in the copied test runtime inside that disposable host. Production runtime logging remains disabled. CI runs this real suite separately from deterministic platform fixtures.

`@omniweaver/runtime/testing` exports an explicit QuickJS fixture executor used by deterministic platform tests. It is not a production backend and does not verify Node/gVisor isolation. Run the opt-in real smoke suite on the supported execution host before deploying this backend.
