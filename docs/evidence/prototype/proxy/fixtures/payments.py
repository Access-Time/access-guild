def create_payment(amount_cents):
    if amount_cents < 0:
        raise ValueError("amount must be positive")
    return {"amount_cents": amount_cents}
