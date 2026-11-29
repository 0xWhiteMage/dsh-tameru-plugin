# Improvement register

R-0001 | malformed-content-blocks | Malformed runtime content blocks fail open across plan, query, labels and trail [PR #47]
R-0002 | risky-optional-repeat | riskyPattern refuses a repeated group with an optional part (`(a?b?)+`) [PR #48]
R-0003 | risky-sequential-optionals | riskyPattern refuses long runs of ?/{0,1} optionals that partition a line polynomially [PR #48]
R-0004 | lazy-question-escape | riskyPattern counts a `?` on an escaped or literal character (`(\}?\}?)+`) [PR #50]
R-0005 | risky-wide-brace | riskyPattern counts a {n,m} with span > 10 (or open) toward the unbounded-repeat cap [PR #52]
R-0006 | stock-config-guard | stockThreshold rejects non-finite ratio/headroom and policyFor tolerates malformed modelPolicies [PR #53]
R-0007 | panel-state-guard | panel reads pins through pinsOf and guards limits/chat so a malformed state answer no longer crashes the bar [PR #55]
