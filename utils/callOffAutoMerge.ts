import { isPullfrog } from "./isPullfrog.ts";
import type { OutstandingThreadsCtx } from "./outstandingThreads.ts";

const ARMED_MERGE = /* GraphQL */ `
  query ($owner: String!, $name: String!, $prNumber: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $prNumber) { id headRefOid autoMergeRequest { enabledBy { login } } }
    }
  }`;

type ArmedMerge = {
  repository: {
    pullRequest: {
      id: string;
      headRefOid: string;
      autoMergeRequest: { enabledBy: { login: string } | null } | null;
    };
  };
};

const DISABLE_AUTO_MERGE = /* GraphQL */ `
  mutation ($pullRequestId: ID!) {
    disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { clientMutationId }
  }`;

/**
 * turns off a merge Pullfrog set to run, and says whether there was one. a person's is theirs to
 * keep. a caller acting on news of one commit passes it, and a PR that has moved on is left alone.
 */
export async function callOffAutoMerge(
  ctx: OutstandingThreadsCtx,
  params: { pullNumber: number; headSha?: string }
): Promise<boolean> {
  const response = await ctx.octokit.graphql<ArmedMerge>(ARMED_MERGE, {
    owner: ctx.repo.owner,
    name: ctx.repo.name,
    prNumber: params.pullNumber,
  });
  const pr = response.repository.pullRequest;
  const isOwn = ctx.isPullfrog ?? isPullfrog;
  if (!isOwn(pr.autoMergeRequest?.enabledBy?.login)) return false;
  if (params.headSha && params.headSha !== pr.headRefOid) return false;
  await ctx.octokit.graphql(DISABLE_AUTO_MERGE, { pullRequestId: pr.id });
  return true;
}
