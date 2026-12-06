[.services | to_entries[] | .key as $s | .value as $v
 | (if $v.read_only != true then "\($s): root filesystem is not read-only" else empty end),
   (if ($v.cap_drop // []) | index("ALL") | not then "\($s): does not drop all capabilities" else empty end),
   (if ($v.security_opt // []) | index("no-new-privileges:true") | not then "\($s): allows new privileges" else empty end),
   (if $v.privileged == true then "\($s): runs privileged" else empty end),
   (if ($v.user // "") | test("^(root|0)(:|$)") or ($v.user == null) then "\($s): has no non-root user" else empty end),
   (if (($v.mem_limit // 0) | tonumber) <= 0 or ($v.cpus // 0) <= 0 or ($v.pids_limit // 0) <= 0 then "\($s): has no memory, CPU or process limit" else empty end),
   ($v.ports // [] | .[] | select(.host_ip != "127.0.0.1") | "\($s): publishes port \(.published) beyond loopback"),
   ($v.volumes // [] | .[] | select((.source // "") | test("docker\\.sock|/\\.(ssh|aws|config)\\b")) | "\($s): mounts \(.source)"),
   ($v.environment // {} | keys[] | select(test("^(BOARD_TOKEN(_FILE)?|VERCEL_TOKEN|VERCEL_OIDC_TOKEN)$")) | "\($s): holds the Board credential variable \(.)"),
   ($v.environment // {} | keys[] | select(test("^CONVEX_")) | "\($s): holds the Convex setting \(.); agents get only HUB_URL"),
   ($v.environment // {} | to_entries[] | select((.key | test("^MACHINE_KEY$")) or ((.value // "") | tostring | test("agm_[A-Za-z0-9_-]{43}"))) | "\($s): holds a machine key in \(.key); give it only as a secret"),
   ($v.environment // {} | to_entries[] | select((.key | test("^MACHINE_KEY_FILE$")) and ((.value // "") | tostring | startswith("/run/secrets/") | not)) | "\($s): reads its machine key from \(.value), not a secret")
] | if length > 0 then (.[] | "::error::\(.)"), ("\(length) hardening problem(s)\n" | halt_error(1)) else "Every agent service is hardened." end
