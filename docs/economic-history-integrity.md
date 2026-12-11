# Economic history: scope of integrity verification

A valid HMAC authenticates the covered fields of a row the reader reaches. It does not authenticate rows the reader never examines. The reader must verify a reachable row before trusting its action to decide whether it is relevant. An invalid batch must take precedence over a successful event match.

These are acceptance criteria, not verified guarantees of the current implementation. A passing regression for a reachable withdrawal with intact links would establish detection of the tested field alteration. A separate regression for an invalid batch would establish that finishing the event search cannot override the invalid result.

Neither regression would prove completeness. Without an independently authenticated expected endpoint, reaching the last observable row does not prove that no rows were removed or disconnected.
