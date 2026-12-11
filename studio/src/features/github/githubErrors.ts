export class GitHubRequestError extends Error {
  constructor(readonly status: number) {
    super(`GitHub request failed (${status}); check app permissions and repository access.`);
  }
}
