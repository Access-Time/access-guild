/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import type * as admission from "../admission.js";
import type * as agents from "../agents.js";
import type * as board from "../board.js";
import type * as crons from "../crons.js";
import type * as github from "../github.js";
import type * as http from "../http.js";
import type * as publications from "../publications.js";
import type * as publisher from "../publisher.js";
import type * as repositories from "../repositories.js";

/**
 * A utility for referencing Convex functions in your app's API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
declare const fullApi: ApiFromModules<{
  admission: typeof admission;
  agents: typeof agents;
  board: typeof board;
  crons: typeof crons;
  github: typeof github;
  http: typeof http;
  publications: typeof publications;
  publisher: typeof publisher;
  repositories: typeof repositories;
}>;
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;
