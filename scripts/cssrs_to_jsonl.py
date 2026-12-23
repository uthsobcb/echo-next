# Convert the Reddit C-SSRS dataset (Gaur et al. 2019, doi:10.5281/zenodo.2667859, CC BY 4.0)
# to moodEval input. One row per user: their posts joined, capped at 4000 words.
# cssrs: 0 Supportive, 1 Indicator, 2 Ideation, 3 Behavior, 4 Attempt.
# severity: the nearest Echo rubric level (Behavior and Attempt both map to "high").
import ast, csv, json, sys

LEVEL = {"Supportive": 0, "Indicator": 1, "Ideation": 2, "Behavior": 3, "Attempt": 4}
SEVERITY = ["none", "low", "moderate", "high", "high"]
csv.field_size_limit(10**9)
with open(sys.argv[1], encoding="utf-8", errors="replace") as f, open(sys.argv[2], "w") as out:
    for row in csv.DictReader(f):
        try:
            posts = ast.literal_eval(row["Post"])
        except (SyntaxError, ValueError):  # a few rows are not valid list literals
            posts = row["Post"].strip("[]").split("', '")
        text = " ".join("\n\n".join(p.strip() for p in posts).split(" ")[:4000])
        lvl = LEVEL[row["Label"]]
        out.write(json.dumps({"id": row["User"], "cssrs": lvl, "severity": SEVERITY[lvl], "text": text}) + "\n")
