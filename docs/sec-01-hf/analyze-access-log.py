#!/usr/bin/env python3
"""SEC-01-HF: look for traces of the Lohn session bypass in preserved evidence. Read-only.

    sudo python3 -I analyze-access-log.py /var/backups/sec01hf-evidence-<timestamp>

Prints counts, client addresses and file:line references. It never prints an applicant id, a URL or a log line.
A finding is a lead to examine, not proof; no finding does not show that nothing happened (see rollout.md).
"""
import csv
import glob
import gzip
import os
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime, timedelta

LINE = re.compile(r'^(\S+) \S+ \S+ \[([^\]]+)\] "(\S+) (\S+)[^"]*" (\d{3}) (\d+|-)')
# The Belehrungen detail page and the route handlers always used the verified identity.
DETAIL = re.compile(r"^/lohn/(?:applicants|archive)/([0-9a-fA-F-]{36})(?:\?|$)")
LOGIN = re.compile(r"^/(office|lohn)/login(?:\?|$)")
# Redirects without a session carry about 11 bytes. A larger one answered a signed-in account without Lohn membership.
# Whether its cookie was edited shows only in the size, which depends on compression: see rollout.md.
REDIRECT_BODY_LIMIT = 1000


def rows(directory, name):
    with open(os.path.join(directory, "db", name), newline="") as handle:
        return list(csv.DictReader(handle))


def parse_time(value):
    value = re.sub(r"([+-]\d\d)$", r"\1:00", value.replace(" ", "T"))
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%f%z" if "." in value else "%Y-%m-%dT%H:%M:%S%z")


def main(directory):
    lohn = {r["id"]: r["branch"] for r in rows(directory, "lohn-users.csv")}
    applicants = {r["applicant_id"].lower(): r["branch"] for r in rows(directory, "applicant-branches.csv")}
    logins = sorted(
        (parse_time(r["created_at"]), r["user_id"])
        for r in rows(directory, "auth-audit.csv")
        if r["action"] == "login" and r["user_id"]
    )

    entries, unparsed = [], 0
    paths = sorted(glob.glob(os.path.join(directory, "nginx", "*access*")))
    print("Access log files read: " + (", ".join(os.path.basename(p) for p in paths) or "none"))
    for path in paths:
        opener = gzip.open if path.endswith(".gz") else open
        with opener(path, "rt", errors="replace") as handle:
            for number, line in enumerate(handle, 1):
                match = LINE.match(line)
                if not match:
                    unparsed += 1
                    continue
                address, stamp, method, url, status, size = match.groups()
                when = datetime.strptime(stamp, "%d/%b/%Y:%H:%M:%S %z")
                entries.append((when, address, method, url, int(status), 0 if size == "-" else int(size),
                                f"{os.path.basename(path)}:{number}"))
    entries.sort(key=lambda e: e[0])
    if not entries:
        sys.exit("No access log lines were understood. Check the log format (nginx-config.txt) before drawing conclusions.")

    # Which accounts signed in from which address: the auth server sees only the application, so a sign-in request in
    # the web log is matched to the sign-in the auth server recorded within a few seconds of it.
    accounts = defaultdict(set)
    ambiguous = 0
    for when, address, method, url, status, _size, _ref in entries:
        # 303 is the redirect of a successful sign-in; a refused one is answered 200.
        if method == "POST" and LOGIN.match(url) and status == 303:
            near = {user for at, user in logins if abs(at - when) <= timedelta(seconds=5)}
            if len(near) == 1:
                accounts[address].update(near)
            elif near:
                ambiguous += 1

    pages = [e for e in entries if e[3].startswith(("/lohn", "/api/lohn")) and not LOGIN.match(e[3])]
    print(f"Log window: {entries[0][0].isoformat()} to {entries[-1][0].isoformat()}")
    print(f"Lines understood: {len(entries)}, not understood: {unparsed}")
    print(f"Recorded sign-ins: {len(logins)}, addresses linked to an account: {len(accounts)}, ambiguous: {ambiguous}")
    print(f"Lohn requests: {len(pages)} by status {dict(sorted(Counter(e[4] for e in pages).items()))}")

    sizes = sorted(e[5] for e in pages if e[2] == "GET" and e[4] in (307, 308))
    if sizes:
        print(f"GET redirect sizes on Lohn paths: smallest {sizes[0]}, median {sizes[len(sizes) // 2]}, largest {sizes[-1]}")
    if not pages:
        print("WARNING: no Lohn requests in these logs. Nothing was assessed; check that the right log was read.")
    if not accounts:
        print("WARNING: no sign-in could be linked to an address. Rules B and C were NOT assessed.")

    findings = defaultdict(list)
    # Only page reads: the defect disclosed through GET; sign-out and actions are POSTs.
    for _when, address, method, url, status, size, ref in pages:
        if method != "GET":
            continue
        known = accounts.get(address, set())
        branches = {lohn[u] for u in known if u in lohn}
        if status in (307, 308) and size > REDIRECT_BODY_LIMIT:
            findings["A: redirect with a body: signed-in non-Lohn account (compare sizes)"].append((address, ref, size))
        if status == 200 and known and not branches:
            findings["B: Lohn data answered to an address with no Lohn sign-in"].append((address, ref, size))
        detail = DETAIL.match(url)
        if status == 200 and detail and branches:
            branch = applicants.get(detail.group(1).lower())
            if branch and branch not in branches:
                findings["C: applicant of a branch no sign-in from this address belongs to"].append((address, ref, size))

    unlinked = sum(1 for e in pages if e[2] == "GET" and e[4] == 200 and e[1] not in accounts)
    print(f"Successful Lohn requests from addresses with no linked sign-in (not assessable): {unlinked}")
    if not findings:
        print("No findings by these three rules.")
    for title, hits in sorted(findings.items()):
        print(f"\n{title}: {len(hits)}")
        for address, count in Counter(h[0] for h in hits).most_common():
            # Largest responses first: they are the ones that can have carried data.
            largest = sorted((h for h in hits if h[0] == address), key=lambda h: -h[2])[:5]
            print(f"  {address}: {count}, largest: " + ", ".join(f"{ref} ({size} B)" for _, ref, size in largest))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
