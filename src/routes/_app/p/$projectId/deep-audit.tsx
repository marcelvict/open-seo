// Deep Audit (squirrelscan) — local self-host add-on, not part of upstream.
// The API lives in vite-plugin-deep-audit.ts (Node, beside the worker).
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { PageHeader } from "@/client/components/PageHeader";
import { Alert, AlertTitle } from "@/client/components/ui/alert";
import { Badge } from "@/client/components/ui/badge";
import { Button } from "@/client/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/client/components/ui/card";
import { Input } from "@/client/components/ui/input";
import { pageHead } from "@/client/lib/pageHead";

export const Route = createFileRoute("/_app/p/$projectId/deep-audit")({
  head: () => pageHead("Deep Audit"),
  validateSearch: z.object({ run: z.string().optional() }),
  component: DeepAuditPage,
});

const LEVELS = [
  { value: "quick", label: "Quick", hint: "seed page + sitemaps, 25 pages by default" },
  { value: "surface", label: "Surface", hint: "one page per URL pattern, 100 pages by default" },
  { value: "full", label: "Full", hint: "every page, 500 pages by default" },
] as const;

type Run = {
  id: string;
  url: string;
  level: string;
  maxPages: number;
  status: "running" | "completed" | "failed" | "interrupted";
  startedAt: string;
  finishedAt?: string;
  score?: number;
  grade?: string;
  errors?: number;
  warnings?: number;
  pages?: number;
  error?: string;
  progress?: string;
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json" },
  });
  const isJson = res.headers.get("content-type")?.includes("application/json");
  const body = isJson ? ((await res.json()) as T & { error?: string }) : null;
  if (!res.ok || !body) {
    throw new Error(
      body?.error ??
        "Deep Audit is unavailable. It only runs on a self-hosted OpenSEO with AUTH_MODE=local_noauth and squirrel installed.",
    );
  }
  return body;
}

function DeepAuditPage() {
  const { projectId } = Route.useParams();
  const { run: selectedRunId } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const queryClient = useQueryClient();
  const base = `/api/deep-audit/${encodeURIComponent(projectId)}/runs`;

  const [url, setUrl] = useState("");
  const [level, setLevel] = useState<string>("quick");
  const [maxPages, setMaxPages] = useState("25");

  const runsQuery = useQuery({
    queryKey: ["deep-audit", projectId],
    queryFn: () => api<{ runs: Run[]; current: Run | null }>(base),
    refetchInterval: (query) => (query.state.data?.current ? 2000 : false),
  });

  const start = useMutation({
    mutationFn: () =>
      api<{ run: Run }>(base, {
        method: "POST",
        body: JSON.stringify({ url, level, maxPages: Number(maxPages) }),
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["deep-audit", projectId] }),
  });

  const current = runsQuery.data?.current ?? null;
  const runs = runsQuery.data?.runs ?? [];
  const selected = runs.find(
    (r) => r.id === selectedRunId && r.status === "completed",
  );
  const selectRun = (id: string | undefined) =>
    void navigate({ search: { run: id }, replace: true });

  return (
    <div className="px-4 py-4 md:px-6 md:py-6 pb-24 md:pb-8 overflow-auto">
      <div className="mx-auto max-w-7xl space-y-4">
        <PageHeader
          title="Deep Audit (squirrelscan)"
          description="Runs the squirrelscan CLI on this server, offline. Reports stay on the server."
        />

        {selected ? (
          <ReportView
            run={selected}
            reportBase={`${base}/${selected.id}`}
            onBack={() => selectRun(undefined)}
          />
        ) : (
          <>
            <Card>
              <CardHeader>
                <CardTitle>
                  <h2>Run a deep audit</h2>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <form
                  className="grid grid-cols-1 gap-3 md:grid-cols-12 md:items-end"
                  onSubmit={(event) => {
                    event.preventDefault();
                    start.mutate();
                  }}
                >
                  <label className="space-y-1 md:col-span-6">
                    <span className="text-sm font-medium">URL</span>
                    <Input
                      placeholder="https://example.com"
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      required
                    />
                  </label>
                  <label className="space-y-1 md:col-span-2">
                    <span className="text-sm font-medium">Level</span>
                    <select
                      className="h-10 w-full rounded-lg border border-input bg-transparent px-2 text-sm"
                      value={level}
                      onChange={(e) => setLevel(e.target.value)}
                    >
                      {LEVELS.map((l) => (
                        <option key={l.value} value={l.value}>
                          {l.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="space-y-1 md:col-span-2">
                    <span className="text-sm font-medium">Max pages</span>
                    <Input
                      type="number"
                      min={1}
                      max={500}
                      value={maxPages}
                      onChange={(e) => setMaxPages(e.target.value)}
                    />
                  </label>
                  <Button
                    type="submit"
                    className="md:col-span-2"
                    pending={start.isPending}
                    disabled={Boolean(current)}
                  >
                    {current ? "Running…" : "Run"}
                  </Button>
                  <p className="text-xs text-muted-foreground md:col-span-12">
                    {LEVELS.find((l) => l.value === level)?.hint}. Max pages
                    overrides that (up to 500). Offline mode: squirrelscan&apos;s
                    cloud checks (rendering, surface/full extras) are skipped.
                  </p>
                </form>
                {start.error ? (
                  <Alert variant="destructive" className="mt-3">
                    <AlertTitle>{start.error.message}</AlertTitle>
                  </Alert>
                ) : null}
              </CardContent>
            </Card>

            {current ? (
              <Card>
                <CardContent className="space-y-1 py-4">
                  <div className="font-medium">
                    Auditing {current.url} ({current.level}, up to{" "}
                    {current.maxPages} pages)
                  </div>
                  <div className="text-sm text-muted-foreground">
                    {current.progress ?? "Working…"} · started{" "}
                    {new Date(current.startedAt).toLocaleTimeString()}
                  </div>
                </CardContent>
              </Card>
            ) : null}

            <Card>
              <CardHeader>
                <CardTitle>
                  <h2>Past runs</h2>
                </CardTitle>
              </CardHeader>
              <CardContent>
                {runsQuery.error ? (
                  <Alert variant="destructive">
                    <AlertTitle>{runsQuery.error.message}</AlertTitle>
                  </Alert>
                ) : runs.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {runsQuery.isLoading ? "Loading…" : "No runs yet."}
                  </p>
                ) : (
                  <RunsTable runs={runs} onOpen={selectRun} />
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </div>
  );
}

function RunsTable({
  runs,
  onOpen,
}: {
  runs: Run[];
  onOpen: (id: string) => void;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-left text-muted-foreground">
          <tr>
            <th className="py-2 pr-3 font-medium">Date</th>
            <th className="py-2 pr-3 font-medium">URL</th>
            <th className="py-2 pr-3 font-medium">Level</th>
            <th className="py-2 pr-3 font-medium">Score</th>
            <th className="py-2 pr-3 font-medium">Errors</th>
            <th className="py-2 pr-3 font-medium">Warnings</th>
            <th className="py-2 pr-3 font-medium">Pages</th>
            <th className="py-2 font-medium" />
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={run.id} className="border-t border-border">
              <td className="py-2 pr-3 whitespace-nowrap">
                {new Date(run.startedAt).toLocaleString()}
              </td>
              <td className="py-2 pr-3 max-w-64 truncate" title={run.url}>
                {run.url}
              </td>
              <td className="py-2 pr-3">{run.level}</td>
              {run.status === "completed" ? (
                <>
                  <td className="py-2 pr-3 whitespace-nowrap">
                    <span className="font-semibold">{run.score}</span>{" "}
                    <Badge variant="outline">{run.grade}</Badge>
                  </td>
                  <td className="py-2 pr-3">{run.errors}</td>
                  <td className="py-2 pr-3">{run.warnings}</td>
                  <td className="py-2 pr-3">{run.pages}</td>
                  <td className="py-2 text-right">
                    <Button size="sm" variant="outline" onClick={() => onOpen(run.id)}>
                      View report
                    </Button>
                  </td>
                </>
              ) : (
                <td colSpan={5} className="py-2">
                  <Badge
                    variant={run.status === "running" ? "info" : "destructive"}
                  >
                    {run.status}
                  </Badge>{" "}
                  <span className="text-muted-foreground">{run.error}</span>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ReportView({
  run,
  reportBase,
  onBack,
}: {
  run: Run;
  reportBase: string;
  onBack: () => void;
}) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" onClick={onBack}>
          ← All runs
        </Button>
        <span className="text-sm text-muted-foreground">
          {run.url} · {run.score} {run.grade} ·{" "}
          {new Date(run.startedAt).toLocaleString()}
        </span>
        <span className="ml-auto flex gap-2 text-sm">
          <a className="underline" href={`${reportBase}/report.html`} target="_blank" rel="noreferrer">
            Open in new tab
          </a>
          <a className="underline" href={`${reportBase}/report.json`} target="_blank" rel="noreferrer">
            JSON
          </a>
          <a className="underline" href={`${reportBase}/report.llm.md`} target="_blank" rel="noreferrer">
            LLM
          </a>
        </span>
      </div>
      {/* No allow-same-origin: the report gets an opaque origin. */}
      <iframe
        title="squirrelscan report"
        src={`${reportBase}/report.html`}
        sandbox="allow-scripts"
        className="h-[80vh] w-full rounded-lg border border-border bg-white"
      />
    </div>
  );
}
