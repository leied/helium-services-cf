export interface Env {
    ASSETS: Fetcher;
    /** Signs extension download links. Without it no links are handed out. */
    HMAC_SECRET?: string;
}

export type Handler = (
    request: Request,
    env: Env,
    ctx: ExecutionContext,
) => Response | Promise<Response>;
