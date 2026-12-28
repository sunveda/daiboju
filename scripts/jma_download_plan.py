"""Standalone, read-only view of a JMA queue projection. No archive strings in the page."""

from html import escape
from itertools import zip_longest

STYLE = """
* {box-sizing:border-box}
body {margin:0; background:#f1f5f3; color:#142f32; font:1rem/1.5 system-ui,sans-serif}
main {max-width:760px; margin:auto; padding:clamp(14px,4vw,36px)}
header {color:#0a6459; font-size:.8rem; font-weight:700; text-transform:uppercase; letter-spacing:.09em}
h1 {font-size:clamp(1.85rem,5vw,2.55rem); line-height:1.13; letter-spacing:-.035em; margin:.6rem 0}
p {margin:.7rem 0}
.hero {background:#114a44; color:white; border-radius:16px; padding:1.15rem; margin:1.4rem 0}
.hero strong {display:block; font-size:1.4rem}
progress {width:100%; accent-color:#94e7b8; margin-top:.6rem}
details {margin:.8rem 0; padding:0 1rem; border:1px solid #c3d5cf; border-radius:14px; background:white}
summary {cursor:pointer; padding:1rem 0; font-weight:650; color:#0b554c}
summary:focus-visible {outline:3px solid #9b5100; outline-offset:2px}
details[open] summary {border-bottom:1px solid #dce6e3}
table {width:100%; border-collapse:collapse; text-align:right; font-variant-numeric:tabular-nums}
caption {text-align:left; font-size:.9rem; color:#355953; margin:.8rem 0 .25rem}
th,td {overflow-wrap:anywhere; padding:.5rem .15rem; border-bottom:1px solid #e1ebe7}
th:first-child {text-align:left}
thead th {overflow-wrap:normal}
thead th,footer {font-size:.875rem; color:#355953}
tbody th {font-weight:500}
td:last-child {font-weight:700; color:#0b554c}
table:last-child {margin-bottom:1rem}
footer {margin-top:1.4rem}
h2,h3 {font-size:1.05rem; margin:1rem 0 .4rem}
dl {display:grid; grid-template-columns:repeat(3,1fr); gap:.4rem; margin:.5rem 0 1rem}
dl div {display:flex; flex-direction:column; background:#e0ede7; border-radius:10px; padding:.55rem .75rem}
dt {flex:1; font-size:.875rem; color:#31544d}
dd {margin:0; font-size:1.25rem; font-weight:650; font-variant-numeric:tabular-nums}
@media (max-width:600px) {dl {grid-template-columns:repeat(2,1fr)} dl div {padding:.45rem}}
@media (max-width:420px) {table {font-size:.875rem} thead th {font-size:.8rem} details {padding:0 .7rem}}
@media print {body {background:white} details {break-inside:avoid} .hero {color:inherit; background:white}}
"""


def table(caption, headings, rows):
    header = ''.join(f'<th scope="col">{text}</th>' for text in headings)
    body = ''.join(f'<tr><th scope="row">{escape(label)}</th><td>{a}</td><td>{b}</td></tr>'
                   for label, a, b in rows)
    return (f'<table><caption>{caption}</caption><thead><tr>{header}</tr></thead>'
            f'<tbody>{body}</tbody></table>')


def render_plan(rounds, limit, reserve_retry, product_names):
    """Only fixed labels and aggregate counts cross the boundary into HTML."""
    first = rounds[0]["total"]["pending"]
    last = rounds[-1]["total"]["remainingIfSaved"]
    mode = "Reserve a retry per feed" if reserve_retry else "New reports first"
    parts = page_header("JMA download plan", limit, mode)
    if not first:
        parts.append('<div class="hero"><strong>No pending downloads</strong>'
                     'All four product queues are empty in this snapshot.</div>')
    else:
        noun = 'report' if first == 1 else 'reports'
        parts.append(f'<div class="hero"><strong>{first - last} of {first} {noun} selected</strong>'
                     f'{last} remaining after {len(rounds)} {"round" if len(rounds) == 1 else "rounds"}'
                     f'<progress aria-label="Selected downloads" value="{first - last}" max="{first}"></progress></div>')
        for number, plan in enumerate(rounds, 1):
            total = plan["total"]
            parts.append('<details open>' if number == 1 else '<details>')
            parts.append(f'<summary>Round {number} · {total["selected"]} selected · '
                         f'{total["remainingIfSaved"]} remaining</summary>')
            parts.append(f'<p>Pending before this round · {total["pending"]}<br>'
                         f'Shared across feeds · {total["sharedAcrossFeeds"]}</p>')
            feeds, products = [], []
            for feed in plan["feeds"]:
                batch = feed["batch"]
                retries = sum(row["lastAttemptUnix"] is not None for row in batch)
                feeds.append((feed["feed"].capitalize(), len(batch) - retries, retries))
                for item in feed["backlog"]["products"]:
                    products.append((product_names[item["title"]], item["pending"], item["remainingIfSaved"]))
            parts.append(table("Selected downloads", ("Feed", "New", "Retries"), feeds))
            parts.append(table("Pending by product", ("Product", "Before", "After"), products))
            parts.append('</details>')
    return finish_page(parts)


def page_header(title, limit, mode):
    return ['<!doctype html><html lang="en"><head><meta charset="utf-8">',
             '<meta name="viewport" content="width=device-width,initial-scale=1">',
             """<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">""",
             f'<title>Daiboju · {title}</title><style>{STYLE}</style></head><body><main>',
             f'<header>Daiboju · Offline archive</header><h1>{title}</h1>',
             f'<p>Limit per feed per round · {limit}<br>{mode}</p>']


def finish_page(parts):
    parts.append('<footer>Weather runs first. A shared report uses one download slot and may clear several '
                 'product queues. Each round assumes all selected downloads succeed and no new reports arrive. '
                 'This snapshot does not fetch reports or send alerts.</footer></main></body></html>')
    return '\n'.join(parts)


def round_counts(plan):
    # One strategy may have cleared its backlog before the other.
    if plan is None:
        return set(), (0, 0, 0), {}
    selected = {(feed["feed"], row["url"]) for feed in plan["feeds"] for row in feed["batch"]}
    retries = sum(row["lastAttemptUnix"] is not None for feed in plan["feeds"] for row in feed["batch"])
    remaining = {item["title"]: item["remainingIfSaved"]
                 for feed in plan["feeds"] for item in feed["backlog"]["products"]}
    return selected, (len(selected) - retries, retries, plan["total"]["remainingIfSaved"]), remaining


def timing_summary(counts):
    labels = (("newEarlier", "Earlier with New first"), ("reserveEarlier", "Earlier with Reserve"),
              ("same", "Same round"), ("newOnly", "New first only"),
              ("reserveOnly", "Reserve only"), ("neither", "Neither plan"))
    cells = ''.join(f'<div><dt>{label}</dt><dd>{counts[key]}</dd></div>' for key, label in labels)
    return f'<dl>{cells}</dl>'


def comparison_report(new_first, reserved, limit, product_names, timing):
    """Project only aggregate fields. Archive URLs stay inside the selection check."""
    total, products, coverage, history, new_left, reserve_left = timing
    pending = new_first[0]["total"]["pending"]
    rounds = []

    def counts(values, remaining, attempted):
        fresh, retries, left = values
        return {"newDownloads": fresh, "retries": retries, "remainingIfSaved": left,
                "remainingByAttempt": {"unattempted": left - attempted, "attempted": attempted},
                "remainingByProduct": {title: remaining.get(title, 0) for title in product_names}}

    if pending:
        for number, (a, b) in enumerate(zip_longest(new_first, reserved), 1):
            selected_a, counts_a, products_a = round_counts(a)
            selected_b, counts_b, products_b = round_counts(b)
            rounds.append({"round": number, "sameSelections": selected_a == selected_b,
                           "newFirst": counts(counts_a, products_a, new_left[number - 1] if a else 0),
                           "reserve": counts(counts_b, products_b, reserve_left[number - 1] if b else 0)})
    def clears(title, policy):
        if not pending or not any(products[title].values()):
            return 0
        return next((step["round"] for step in rounds
                     if step[policy]["remainingByProduct"][title] == 0), None)

    return {"limitPerFeed": limit, "pending": pending, "selectionTiming": total,
            "clearsByProduct": {title: {policy: clears(title, policy) for policy in ("newFirst", "reserve")}
                                for title in product_names},
            "timingByCoverage": coverage, "timingByAttempt": history,
            "timingByProduct": {title: products[title] if pending else dict(total) for title in product_names},
            "rounds": rounds}


def clearance_label(number):
    if number is None:
        return "still pending"
    return f"round {number}" if number else "empty at start"


def render_comparison(report, product_names):
    parts = page_header("Compare retry plans", report["limitPerFeed"],
                        "New first prioritizes new reports. "
                        "Reserve keeps one slot per feed for its oldest failed download when available.")
    pending = report["pending"]
    if not pending:
        parts.append('<div class="hero"><strong>No pending downloads</strong>'
                     'All four product queues are empty in this snapshot.</div>')
        return finish_page(parts)

    rounds = report["rounds"]
    changed = sum(not step["sameSelections"] for step in rounds)
    message = (f'Selections differ in {changed} of {len(rounds)} projected '
               f'{"round" if len(rounds) == 1 else "rounds"}' if changed else 'Both plans select the same reports')
    parts.append(f'<div class="hero"><strong>{message}</strong>Starting backlog · {pending} distinct '
                 f'{"report" if pending == 1 else "reports"}</div>')
    total, products = report["selectionTiming"], report["timingByProduct"]
    parts.append('<h2>When each report is selected</h2>'
                 '<p><strong>Earlier</strong> compares reports that both plans select. '
                 'The counts cover the rounds shown. Each report counts once, even if it changes feeds.</p>')
    parts.append(timing_summary(total))
    parts.append('<details><summary>Selection rounds by product</summary>'
                 '<p>Shared reports count once in each product they cover. Each product shows the first '
                 'round that would empty its queue if every selected download succeeded. '
                 'Still pending means the queue extends beyond the rounds shown.</p>')
    for title, name in product_names.items():
        clears = report["clearsByProduct"][title]
        parts.append(f'<h3>{escape(name)}</h3>'
                     f'<p>New first · {clearance_label(clears["newFirst"])}<br>'
                     f'Reserve · {clearance_label(clears["reserve"])}</p>'
                     f'{timing_summary(products[title])}')
    parts.append('</details><details><summary>Selection rounds by feed coverage</summary>'
                 '<p>Each pending report counts once, based on which feeds listed it before the first round.</p>')
    for key, label in (("weatherOnly", "Weather only"), ("volcanoOnly", "Volcano only"),
                       ("bothFeeds", "Both feeds")):
        parts.append(f'<h3>{label}</h3>{timing_summary(report["timingByCoverage"][key])}')
    parts.append('</details><details><summary>Selection rounds by download history</summary>'
                 '<p>A report counts once as previously attempted if either feed recorded an attempt '
                 'for a supported product before the first round. A shared report may still be new '
                 'to the feed that selects it in the tables below.</p>')
    for key, label in (("unattempted", "No previous attempt"), ("attempted", "Previously attempted")):
        parts.append(f'<h3>{label}</h3>{timing_summary(report["timingByAttempt"][key])}')
    parts.append('</details><h2>Round by round</h2>')
    parts.append('<p>Selections differ when either feed picks different reports, regardless of order. '
                 'New downloads and retries use the selecting feed’s history. Remaining reports are split '
                 'by prior attempts across both feeds. A finished plan shows zeros while the other continues.</p>')
    for step in rounds:
        number = step["round"]
        a, b = step["newFirst"], step["reserve"]
        label = 'Same selections' if step["sameSelections"] else 'Different selections'
        parts.append('<details open>' if number == 1 else '<details>')
        parts.append(f'<summary>Round {number} · {label}</summary>')
        parts.append(table("Distinct reports this round", ("Reports", "New first", "Reserve"),
                           [(name, a[key], b[key]) for name, key in (
                               ("New downloads", "newDownloads"), ("Retries", "retries"),
                               ("Remaining", "remainingIfSaved"))] + [
                               (label, a["remainingByAttempt"][key], b["remainingByAttempt"][key])
                               for key, label in (("unattempted", "Left without a prior attempt"),
                                                  ("attempted", "Left with a prior attempt"))]))
        parts.append(table("Pending after this round", ("Product", "New first", "Reserve"),
                           [(name, a["remainingByProduct"][title], b["remainingByProduct"][title])
                            for title, name in product_names.items()]))
        parts.append('</details>')
    return finish_page(parts)
