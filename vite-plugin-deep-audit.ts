// Deep Audit (squirrelscan) — local self-host add-on, not part of upstream.
//
// The app's server code runs in workerd, which cannot start processes, so the
// squirrel CLI is driven from here: Node middleware on the vite dev/preview
// server that answers /api/deep-audit/* before the request reaches the worker.
// These endpoints do not go through OpenSEO's auth, so they are only mounted
// when AUTH_MODE=local_noauth (a single-user box with no login).
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { BlockList, isIP } from "node:net";
import { join, resolve } from "node:path";
import type { Connect, Plugin } from "vite";

const LEVELS = ["quick", "surface", "full"] as const;
type Level = (typeof LEVELS)[number];
const MAX_PAGES = 500;
const JOB_TIMEOUT_MS = 15 * 60_000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

type RunMeta = {
  id: string;
  projectId: string;
  url: string;
  level: Level;
  maxPages: number;
  status: "running" | "completed" | "failed" | "interrupted";
  startedAt: string;
  finishedAt?: string;
  score?: number;
  grade?: string;
  errors?: number;
  warnings?: number;
  passed?: number;
  pages?: number;
  error?: string;
};

type Job = { meta: RunMeta; child?: ChildProcess; progress: string };

// Loopback, private, CGNAT/tailnet, link-local (incl. cloud metadata),
// multicast/reserved and their IPv6 equivalents.
const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const)
  blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 127], // :: and ::1
  ["::ffff:0:0", 96], // IPv4-mapped; checked again as IPv4 below
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const)
  blocked.addSubnet(net, prefix, "ipv6");

function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, "ipv4");
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return blocked.check(mapped[1], "ipv4");
    return blocked.check(address, "ipv6");
  }
  return true;
}

async function validateTargetUrl(raw: unknown): Promise<string> {
  if (typeof raw !== "string" || raw.length > 2048)
    throw new Error("Enter a URL.");
  let url: URL;
  try {
    url = new URL(raw.trim().includes("://") ? raw.trim() : `https://${raw.trim()}`);
  } catch {
    throw new Error("That is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("Only http and https URLs can be audited.");
  if (url.username || url.password)
    throw new Error("URLs with credentials are not allowed.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "localhost" ||
    /\.(localhost|local|localdomain|internal|home\.arpa|ts\.net)$/.test(host)
  )
    throw new Error("Local and private hosts cannot be audited.");
  const addresses = isIP(host)
    ? [{ address: host }]
    : await lookup(host, { all: true }).catch(() => {
        throw new Error(`Could not resolve ${host}.`);
      });
  if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a.address)))
    throw new Error("Local and private hosts cannot be audited.");
  url.hash = "";
  return url.toString();
}

function clampPages(raw: unknown): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return 25;
  return Math.min(MAX_PAGES, Math.max(1, n));
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 16_384) throw new Error("Request too large.");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function stripAnsi(text: string) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
}

function run(
  bin: string,
  args: string[],
  env: Record<string, string | undefined>,
  job: Job,
  timeoutMs: number,
): Promise<number> {
  return new Promise((resolveExit, reject) => {
    const child = spawn(bin, args, { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    job.child = child;
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const onData = (buf: Buffer) => {
      const lines = stripAnsi(buf.toString("utf8"))
        .split(/[\r\n]+/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length) job.progress = lines[lines.length - 1].slice(0, 200);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      job.child = undefined;
      if (signal === "SIGKILL") reject(new Error("Timed out after 15 minutes."));
      else resolveExit(code ?? 1);
    });
  });
}

export function deepAudit(): Plugin {
  const enabled = process.env.AUTH_MODE === "local_noauth";
  const reportsDir = resolve(
    process.env.DEEP_AUDIT_DIR ?? join(process.cwd(), ".deep-audit"),
  );
  const bin = process.env.SQUIRREL_BIN ?? "squirrel";
  let current: Job | undefined;

  const squirrelEnv = (): Record<string, string | undefined> => ({
    PATH: process.env.PATH,
    // squirrel keeps its config and crawl cache under $HOME/.squirrel; keep it
    // on the reports volume so it survives container restarts.
    HOME: join(reportsDir, ".home"),
    NO_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
    NO_COLOR: "1",
    CI: "1",
  });

  const runDir = (projectId: string, runId: string) =>
    join(reportsDir, projectId, runId);

  async function writeMeta(meta: RunMeta) {
    await writeFile(
      join(runDir(meta.projectId, meta.id), "meta.json"),
      JSON.stringify(meta, null, 2),
    );
  }

  async function execute(job: Job) {
    const { meta } = job;
    const dir = runDir(meta.projectId, meta.id);
    const env = squirrelEnv();
    const started = Date.now();
    const remaining = () => Math.max(1000, JOB_TIMEOUT_MS - (Date.now() - started));
    try {
      job.progress = "Crawling…";
      const code = await run(
        bin,
        [
          "audit",
          meta.url,
          "--offline",
          "--no-publish",
          "--level",
          meta.level,
          "--max-pages",
          String(meta.maxPages),
          // Ask squirrel to wrap up on its own (partial report) before the
          // hard kill.
          "--max-duration",
          String(Math.floor((JOB_TIMEOUT_MS - 60_000) / 1000)),
          "--format",
          "json",
          "-o",
          join(dir, "report.json"),
        ],
        env,
        job,
        remaining(),
      );
      let report: {
        meta?: { totalPages?: number };
        score?: { overall?: number; grade?: string };
        summary?: { passed?: number; warnings?: number; failed?: number };
      };
      try {
        report = JSON.parse(await readFile(join(dir, "report.json"), "utf8"));
      } catch {
        throw new Error(
          code === 4
            ? "The URL redirects to another site. Audit the final URL instead."
            : `squirrel exited with code ${code}: ${job.progress}`,
        );
      }
      job.progress = "Writing HTML report…";
      for (const [format, file] of [
        ["html", "report.html"],
        ["llm", "report.llm.md"],
      ])
        await run(
          bin,
          ["report", "-i", join(dir, "report.json"), "--format", format, "-o", join(dir, file)],
          env,
          job,
          remaining(),
        );
      Object.assign(meta, {
        status: "completed",
        score: report.score?.overall,
        grade: report.score?.grade,
        errors: report.summary?.failed,
        warnings: report.summary?.warnings,
        passed: report.summary?.passed,
        pages: report.meta?.totalPages,
      });
    } catch (err) {
      meta.status = "failed";
      meta.error = err instanceof Error ? err.message : String(err);
    }
    meta.finishedAt = new Date().toISOString();
    await writeMeta(meta).catch(() => undefined);
    current = undefined;
  }

  async function listRuns(projectId: string): Promise<RunMeta[]> {
    const base = join(reportsDir, projectId);
    const ids = await readdir(base).catch(() => [] as string[]);
    const runs: RunMeta[] = [];
    for (const id of ids) {
      try {
        const meta = JSON.parse(
          await readFile(join(base, id, "meta.json"), "utf8"),
        ) as RunMeta;
        // A run left "running" by a previous process will never finish.
        if (meta.status === "running" && current?.meta.id !== meta.id)
          meta.status = "interrupted";
        runs.push(meta);
      } catch {
        /* not a run directory */
      }
    }
    return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  const handler: Connect.NextHandleFunction = (req, res, next) => {
    const path = (req.url ?? "").split("?")[0];
    if (!path.startsWith("/api/deep-audit/")) return next();
    void (async () => {
      const parts = path.slice("/api/deep-audit/".length).split("/");
      const [projectId, section, runId, file] = parts;
      if (!ID_RE.test(projectId ?? "") || section !== "runs")
        return sendJson(res, 404, { error: "Not found" });

      // GET /api/deep-audit/:projectId/runs
      if (parts.length === 2 && req.method === "GET") {
        return sendJson(res, 200, {
          runs: await listRuns(projectId),
          current: current
            ? { ...current.meta, progress: current.progress }
            : null,
        });
      }

      // POST /api/deep-audit/:projectId/runs  {url, level, maxPages}
      if (parts.length === 2 && req.method === "POST") {
        if (current)
          return sendJson(res, 409, {
            error: `Busy: an audit of ${current.meta.url} is already running.`,
          });
        let body: { url?: unknown; level?: unknown; maxPages?: unknown };
        try {
          body = (await readBody(req)) as typeof body;
        } catch {
          return sendJson(res, 400, { error: "Invalid request body." });
        }
        const level = LEVELS.find((l) => l === body.level);
        if (!level) return sendJson(res, 400, { error: "Unknown audit level." });
        let url: string;
        try {
          url = await validateTargetUrl(body.url);
        } catch (err) {
          return sendJson(res, 400, { error: (err as Error).message });
        }
        if (current)
          return sendJson(res, 409, { error: "Busy: an audit is already running." });
        const meta: RunMeta = {
          id: randomUUID(),
          projectId,
          url,
          level,
          maxPages: clampPages(body.maxPages),
          status: "running",
          startedAt: new Date().toISOString(),
        };
        const job: Job = { meta, progress: "Starting…" };
        current = job;
        try {
          await mkdir(runDir(projectId, meta.id), { recursive: true });
          await writeMeta(meta);
        } catch (err) {
          current = undefined;
          throw err;
        }
        void execute(job);
        return sendJson(res, 202, { run: meta });
      }

      // GET /api/deep-audit/:projectId/runs/:runId/(report.html|report.json|report.llm.md)
      const files: Record<string, string> = {
        "report.html": "text/html; charset=utf-8",
        "report.json": "application/json; charset=utf-8",
        "report.llm.md": "text/markdown; charset=utf-8",
      };
      if (
        parts.length === 4 &&
        req.method === "GET" &&
        ID_RE.test(runId ?? "") &&
        files[file ?? ""]
      ) {
        let content: Buffer;
        try {
          content = await readFile(join(runDir(projectId, runId), file));
        } catch {
          return sendJson(res, 404, { error: "Report not found." });
        }
        res.statusCode = 200;
        res.setHeader("content-type", files[file]);
        res.setHeader("x-content-type-options", "nosniff");
        res.setHeader("cache-control", "no-store");
        // Even when opened directly, the report gets an opaque origin and
        // cannot touch OpenSEO's cookies, storage or APIs.
        res.setHeader("content-security-policy", "sandbox allow-scripts");
        return res.end(content);
      }
      return sendJson(res, 404, { error: "Not found" });
    })().catch((err) => {
      if (!res.headersSent)
        sendJson(res, 500, { error: (err as Error).message ?? "Server error" });
    });
  };

  return {
    name: "openseo-deep-audit",
    configResolved(config) {
      if (config.command === "build") return;
      config.logger.info(
        enabled
          ? `[deep-audit] squirrelscan Deep Audit ON (AUTH_MODE=local_noauth), reports in ${reportsDir}`
          : "[deep-audit] squirrelscan Deep Audit OFF (only enabled with AUTH_MODE=local_noauth)",
      );
    },
    configureServer(server) {
      if (enabled) server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      if (enabled) server.middlewares.use(handler);
    },
  };
}
