import { describe, expect, it } from "vitest";
import { boardCredentialsInReviewer } from "./verify.ts";

const reviewer = (overrides: {
  mounts?: { Source: string; Destination: string }[];
  env?: string[];
}) => ({
  Mounts: overrides.mounts ?? [
    {
      Source: "/srv/factory/.state/reviewer/bridge-key",
      Destination: "/run/secrets/reviewer_bridge_key",
    },
  ],
  Config: {
    Env: overrides.env ?? [
      "GITHUB_BRIDGE_URL=https://bridge.example.test/api/github/repository-access",
    ],
  },
});

describe("Board credentials in the reviewer container", () => {
  it("finds none when the reviewer has only its reviewer access key", () => {
    expect(boardCredentialsInReviewer(reviewer({}))).toEqual([]);
  });

  it("names a mounted Board token, by its source or its secret name", () => {
    expect(
      boardCredentialsInReviewer(
        reviewer({
          mounts: [
            {
              Source: "/srv/factory/.state/reviewer/board-token",
              Destination: "/run/secrets/token",
            },
            { Source: "/tmp/x", Destination: "/run/secrets/reviewer_board_token" },
          ],
        }),
      ),
    ).toEqual([
      "mount /srv/factory/.state/reviewer/board-token -> /run/secrets/token",
      "mount /tmp/x -> /run/secrets/reviewer_board_token",
    ]);
  });

  it("names Board credential variables without their values", () => {
    const found = boardCredentialsInReviewer(
      reviewer({
        env: ["BOARD_TOKEN=secret-token", "BOARD_TOKEN_FILE=/run/secrets/t", "VERCEL_TOKEN=v"],
      }),
    );

    expect(found).toEqual([
      "variable BOARD_TOKEN",
      "variable BOARD_TOKEN_FILE",
      "variable VERCEL_TOKEN",
    ]);
    expect(found.join(" ")).not.toContain("secret-token");
  });
});
