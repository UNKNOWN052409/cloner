"""Proof of an integer specification, paired with bounded JS implementation checks."""
import json
from z3 import Int, If, Solver, And, Or, Not, sat, unsat

remaining = Int("remaining")
duration = If(remaining < 600, 0, If(remaining - 500 < 2500, remaining - 500, 2500))
timeout = If(remaining < 600, 0, duration + 500)
next_remaining = Int("next_remaining")
next_duration = If(next_remaining < 600, 0, If(next_remaining - 500 < 2500, next_remaining - 500, 2500))
claims = {
    "duration_and_timeout_are_bounded": And(duration >= 0, duration <= 2500, timeout >= 0, timeout <= remaining),
    "reserve_is_preserved_when_work_runs": Or(duration == 0, And(duration >= 100, timeout - duration == 500)),
    "duration_is_monotonic": Or(next_remaining < remaining, next_duration >= duration),
}
results = []
for name, claim in claims.items():
    solver = Solver()
    solver.add(remaining >= 0, next_remaining >= 0, Not(claim))
    result = solver.check()
    entry = {"claim": name, "negation": str(result), "provedForModel": result == unsat}
    if result == sat:
        entry["counterexample"] = str(solver.model())
    results.append(entry)
print(json.dumps({"model": "unbounded nonnegative integer milliseconds", "implementationLink": "scripts/test-invariant-properties.mjs exhaustively checks 0..100000 and samples finite doubles; this is not a proof of all JavaScript behavior", "results": results}, indent=2))
assert all(result["provedForModel"] for result in results)
