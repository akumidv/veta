"""Call and token counters; a limit that is absent means unlimited."""


class Budget:
    def __init__(self, limits=None):
        limits = limits or {}
        self.calls = limits.get("calls")
        self.tokens = limits.get("tokens")
        self.calls_used = 0
        self.tokens_used = 0

    def exhausted(self):
        return (self.calls is not None and self.calls_used >= self.calls) or (
            self.tokens is not None and self.tokens_used >= self.tokens
        )

    def charge_call(self):
        self.calls_used += 1

    def charge_tokens(self, tokens):
        self.tokens_used += tokens
