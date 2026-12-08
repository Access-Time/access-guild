import { v } from "convex/values";
import { gitHubDelivered, gitHubPullRequest } from "./github.ts";

export const subject = v.union(gitHubPullRequest);

export const delivered = v.union(gitHubDelivered);
