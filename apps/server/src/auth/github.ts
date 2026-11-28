import type { GithubProfile } from "../users/repository.js";

export interface GithubOAuth {
  authorizeUrl(state: string): string;
  profileFor(code: string): Promise<GithubProfile>;
}

const TIMEOUT_MS = 10_000;

export class HttpGithubOAuth implements GithubOAuth {
  constructor(private readonly options: { clientId: string; clientSecret: string; callbackUrl: string }) {}

  authorizeUrl(state: string): string {
    const url = new URL("https://github.com/login/oauth/authorize");
    url.searchParams.set("client_id", this.options.clientId);
    url.searchParams.set("redirect_uri", this.options.callbackUrl);
    url.searchParams.set("state", state);
    return url.toString();
  }

  async profileFor(code: string): Promise<GithubProfile> {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: this.options.clientId,
        client_secret: this.options.clientSecret,
        code,
        redirect_uri: this.options.callbackUrl,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const token = ((await tokenRes.json().catch(() => ({}))) as { access_token?: string }).access_token;
    if (!token) throw new Error("GitHub token exchange failed");

    const userRes = await fetch("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "codeduel" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!userRes.ok) throw new Error(`GitHub user fetch failed (${userRes.status})`);
    const gh = (await userRes.json()) as { id: number; login: string; name: string | null; avatar_url: string | null };
    return { githubId: gh.id, login: gh.login, name: gh.name, avatarUrl: gh.avatar_url };
  }
}
