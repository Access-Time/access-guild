(.services | keys | sort) as $services
| [
    ($roles | sort | if . != $services then "compose services \($services) differ from the agents/ folders \(.)" else empty end),
    ($roles[] as $r
      | .services[$r] // empty
      | (.secrets // [] | map(.source)) as $secrets
      | ("\($r)_machine_key", "\($r)_eve_key")
      | select(. as $s | $secrets | index($s) | not)
      | "\($r): has no \(.) secret")
  ]
| if length > 0 then (.[] | "::error::\(.)"), ("\(length) agent service problem(s)\n" | halt_error(1)) else "Every agent has its service." end
