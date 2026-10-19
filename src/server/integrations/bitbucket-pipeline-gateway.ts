import { z } from "zod";
import type { Pipeline, PipelineSummary } from "../../shared/schemas/pipeline.js";
import { NotFoundError, ValidationError } from "../core/errors.js";

/** Reads your Bitbucket pipelines over the REST API. Nothing here writes. */
export interface PipelineGateway {
  /** This repo's recent non-successful pipelines, newest first. */
  failedPipelines(workspace: string, repo: string): Promise<PipelineSummary[]>;
  /** One pipeline's detail (failing step + log tail), or null if it doesn't exist / isn't visible. */
  pipeline(workspace: string, repo: string, uuid: string): Promise<Pipeline | null>;
}

/** Just what Tracewise can read a Bitbucket token out of; the token itself never leaves the server. */
export interface BitbucketToken {
  token(): Promise<string | null>;
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<Response>;

const API = "https://api.bitbucket.org/2.0";
const PAGE = 20;
const LOG_TAIL = 8_000;

const commitSchema = z.object({ hash: z.string().optional(), message: z.string().optional() }).optional();
const targetSchema = z
  .object({ ref_name: z.string().optional(), commit: commitSchema })
  .optional();
const resultSchema = z.object({ name: z.string().optional() }).optional();
const stateSchema = z.object({ name: z.string().optional(), result: resultSchema }).optional();

const pipelineApiSchema = z.object({
  uuid: z.string(),
  build_number: z.number().int().nonnegative().optional(),
  state: stateSchema,
  target: targetSchema,
  created_on: z.string().optional(),
});
const pipelineListSchema = z.object({ values: z.array(pipelineApiSchema).default([]) });

const stepSchema = z.object({ uuid: z.string(), name: z.string().optional(), state: stateSchema });
const stepListSchema = z.object({ values: z.array(stepSchema).default([]) });

type PipelineApi = z.infer<typeof pipelineApiSchema>;

const isFailed = (state: z.infer<typeof stateSchema>): boolean =>
  state?.name === "COMPLETED" && Boolean(state.result?.name) && state.result?.name !== "SUCCESSFUL";

const tail = (text: string, max: number): string => (text.length <= max ? text : `…${text.slice(-max)}`);

export class BitbucketPipelineGateway implements PipelineGateway {
  constructor(
    private readonly credential: BitbucketToken,
    private readonly fetchFn: FetchLike = globalThis.fetch,
  ) {}

  async failedPipelines(workspace: string, repo: string): Promise<PipelineSummary[]> {
    const base = `${API}/repositories/${enc(workspace)}/${enc(repo)}/pipelines`;
    const data = pipelineListSchema.parse(await this.getJson(`${base}/?sort=-created_on&pagelen=${PAGE}`));
    return data.values.filter((pipeline) => isFailed(pipeline.state)).map((pipeline) => this.summary(workspace, repo, pipeline));
  }

  async pipeline(workspace: string, repo: string, uuid: string): Promise<Pipeline | null> {
    const base = `${API}/repositories/${enc(workspace)}/${enc(repo)}/pipelines/${enc(uuid)}`;
    const raw = await this.getJson(base, { allowMissing: true });
    if (raw === null) return null;
    const pipeline = pipelineApiSchema.parse(raw);
    const steps = stepListSchema.parse(await this.getJson(`${base}/steps/`)).values;
    const failed = steps.find((step) => isFailed(step.state));
    const log = failed ? await this.getText(`${base}/steps/${enc(failed.uuid)}/log`).catch(() => "") : "";
    return {
      ...this.summary(workspace, repo, pipeline),
      commitMessage: pipeline.target?.commit?.message ?? "",
      failedStep: failed?.name ?? "",
      logsExcerpt: tail(log, LOG_TAIL),
    };
  }

  private summary(workspace: string, repo: string, pipeline: PipelineApi): PipelineSummary {
    const buildNumber = pipeline.build_number ?? 0;
    return {
      uuid: pipeline.uuid,
      repo,
      buildNumber,
      result: pipeline.state?.result?.name ?? "",
      branch: pipeline.target?.ref_name ?? "",
      commit: (pipeline.target?.commit?.hash ?? "").slice(0, 8),
      ...(pipeline.created_on ? { createdOn: pipeline.created_on } : {}),
      url: `https://bitbucket.org/${workspace}/${repo}/pipelines/results/${String(buildNumber)}`,
    };
  }

  private async getJson(url: string, options?: { allowMissing?: boolean }): Promise<unknown> {
    const response = await this.send(url);
    if (response.status === 404) {
      if (options?.allowMissing) return null;
      throw new NotFoundError("That Bitbucket repository or pipeline wasn't found (check the workspace and repo slug).");
    }
    this.ensureOk(response);
    return response.json();
  }

  private async getText(url: string): Promise<string> {
    const response = await this.send(url);
    this.ensureOk(response);
    return response.text();
  }

  private async send(url: string): Promise<Response> {
    const token = await this.credential.token();
    if (!token) throw new ValidationError("Connect Bitbucket in Settings → Bitbucket first.");
    return this.fetchFn(url, { headers: { authorization: `Bearer ${token}`, accept: "application/json" } });
  }

  private ensureOk(response: Response): void {
    if (response.status === 401 || response.status === 403) {
      throw new ValidationError("Bitbucket rejected the token — check it and that it has 'Pipelines: read'.");
    }
    if (!response.ok) throw new ValidationError(`Bitbucket returned ${String(response.status)}.`);
  }
}

/** Path segments (workspace, repo slug, braced UUID) are user data: encode them. */
const enc = (segment: string): string => encodeURIComponent(segment);
