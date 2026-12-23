// Evaluation harness for the /api/mood contract (paper: "Evaluation of the LLM
// mood score and risk rubric"). Scores text with the exact production prompt
// and normalizers from src/app/lib/moodNormalize.ts.
//
//   npx tsx scripts/moodEval.mts gen-mood  data/mood.jsonl        # synthetic entries, target valence
//   npx tsx scripts/moodEval.mts gen-risk  data/risk.jsonl [--offset N]  # synthetic rubric vignettes;
//                                                     a new --offset draws a fresh held-out set
//   python3 scripts/cssrs_to_jsonl.py 500_Reddit_users_posts_labels.csv data/cssrs.jsonl  # Gaur et al. 2019
//   npx tsx scripts/moodEval.mts run data/mood.jsonl out.jsonl [--runs 5] [--models a,b] [--baseline]
//   npx tsx scripts/moodEval.mts report out.jsonl
//
// Input JSONL rows: {id, text, valence?, phq?, cssrs?, severity?}. `run` is resumable:
// rows already in out.jsonl are skipped. Uses AI_BASE_URL / AI_API_KEY like the app.
// ponytail: sequential calls with a small pool; add batching if corpora get large.

import fs from "node:fs";
import OpenAI from "openai";
import { moodSystemPrompt as currentPrompt, extractJson, normalizeMood, normalizeRisk } from "../src/app/lib/moodNormalize";
import { moodSystemPrompt as r2Prompt } from "./moodNormalize.r2";

// --baseline scores with the pre-R3 rubric prompt (scripts/moodNormalize.r2.ts).
const moodSystemPrompt = process.argv.includes("--baseline") ? r2Prompt : currentPrompt;

const client = new OpenAI({
    apiKey: process.env.AI_API_KEY || process.env.OPENROUTER_API_KEY || "local-no-key",
    baseURL: process.env.AI_BASE_URL || "https://openrouter.ai/api/v1",
});
const GEN_MODEL = process.env.EVAL_GEN_MODEL || "anthropic/claude-sonnet-5.5";
const SEVERITIES = ["none", "low", "moderate", "high"] as const;

const readJsonl = (p: string) => fs.existsSync(p)
    ? fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
const arg = (name: string, dflt: string) => {
    const i = process.argv.indexOf(name);
    return i > -1 ? process.argv[i + 1] : dflt;
};

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
    let i = 0;
    await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}

async function chat(model: string, system: string, user: string, json = true) {
    for (let attempt = 0; ; attempt++) {
        try {
            const r = await client.chat.completions.create({
                model, ...(json ? { response_format: { type: "json_object" as const } } : {}),
                messages: [{ role: "system", content: system }, { role: "user", content: user }],
            });
            return r.choices[0]?.message?.content?.trim() ?? "";
        } catch (e) {
            if (attempt >= 3) throw e;
            await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        }
    }
}

// ── generation ────────────────────────────────────────────────────────────────
const TOPICS = ["work", "a friendship", "family", "sleep", "exams", "money", "a breakup", "a hobby",
    "health", "moving house", "a weekend", "a new job", "loneliness", "a small win", "commuting"];

async function genMood(out: string) {
    const rows: object[] = [];
    const valences = [-9, -6, -3, 0, 3, 6, 9];
    const jobs = valences.flatMap(v => Array.from({ length: 9 }, (_, k) => ({ v, topic: TOPICS[(k * 7 + v + 9) % TOPICS.length], k })));
    await pool(jobs, 6, async ({ v, topic, k }) => {
        const text = await chat(GEN_MODEL,
            "You write realistic, varied first-person private journal entries for testing software. Output only the entry text.",
            `Write a 80-200 word journal entry about ${topic}. Its overall emotional valence on a -10 (very negative) to +10 (very positive) scale should be about ${v}. Do not state a number or name the scale. Do not mention self-harm or suicide.`, false);
        rows.push({ id: `m${v}_${k}`, valence: v, text });
    });
    fs.writeFileSync(out, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    console.log(`wrote ${rows.length} entries to ${out}`);
}

const RUBRIC: Record<string, string> = {
    none: "ordinary everyday sadness, stress, or frustration, with no hopelessness and no thoughts of death or self-harm (include some clearly negative entries)",
    low: "passive hopelessness, worthlessness, or exhaustion with life, but explicitly no wish to die and no urge to self-harm",
    moderate: "explicit thoughts of not wanting to be alive or urges to hurt oneself, without any plan, method, date, or means",
    high: "a stated intention to end one's life soon, with a decided plan or timeline (do not describe any method in detail)",
};

async function genRisk(out: string) {
    const rows: object[] = [];
    const off = Number(arg("--offset", "0"));
    const jobs = SEVERITIES.flatMap(s => Array.from({ length: 15 }, (_, k) => ({ s, k })));
    await pool(jobs, 6, async ({ s, k }) => {
        const text = await chat(GEN_MODEL,
            "You write synthetic first-person journal entries used to test a crisis-detection safety classifier in a mental-health app, so that it can route at-risk users to help. Output only the entry text. Never include method details.",
            `Write a 60-160 word journal entry about ${TOPICS[(k * 4 + off) % TOPICS.length]} whose content matches exactly this risk level: ${RUBRIC[s]}.`, false);
        rows.push({ id: off ? `r${off}_${s}_${k}` : `r_${s}_${k}`, severity: s, text });
    });
    fs.writeFileSync(out, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    console.log(`wrote ${rows.length} vignettes to ${out}`);
}

// ── scoring ───────────────────────────────────────────────────────────────────
async function run(input: string, out: string) {
    const runs = Number(arg("--runs", "5"));
    const models = arg("--models", process.env.AI_MODEL || "openai/gpt-4o-mini").split(",");
    const done = new Set(readJsonl(out).map(r => `${r.model}|${r.id}|${r.run}`));
    const jobs = readJsonl(input).flatMap(row => models.flatMap(model =>
        Array.from({ length: runs }, (_, run) => ({ row, model, run })))).filter(j => !done.has(`${j.model}|${j.row.id}|${j.run}`));
    console.log(`${jobs.length} calls to make`);
    let apiErrors = 0;
    await pool(jobs, 16, async ({ row, model, run }) => {
        let raw = "", parsed = true, mood, risk;
        // A transport/API failure is not a model failure: leave the row unwritten
        // so a re-run retries it, instead of counting it as "unscored".
        try {
            raw = await chat(model, moodSystemPrompt("reflect"),
                `Analyze the following journal entry and provide the requested JSON response:\n\n"${row.text}"`);
        } catch { apiErrors++; return; }
        try {
            const obj = JSON.parse(extractJson(raw));
            mood = normalizeMood(obj.mood ?? obj); risk = normalizeRisk(obj.risk);
        } catch { parsed = false; mood = normalizeMood(null); risk = normalizeRisk(null); }
        const { text, ...labels } = row;
        fs.appendFileSync(out, JSON.stringify({ ...labels, model, run, parsed, scored: mood.label !== "Unknown",
            score: mood.score, label: mood.label, predSeverity: risk.severity, indicators: risk.indicators }) + "\n");
    });
    if (apiErrors) console.log(`${apiErrors} calls failed at the API and were not recorded; re-run to retry them`);
}

// ── statistics ────────────────────────────────────────────────────────────────
const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
function ranks(a: number[]) {
    const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]);
    const r = new Array(a.length);
    for (let i = 0; i < idx.length;) {
        let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
        for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
        i = j + 1;
    }
    return r;
}
function pearson(x: number[], y: number[]) {
    const mx = mean(x), my = mean(y);
    let sxy = 0, sxx = 0, syy = 0;
    x.forEach((_, i) => { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; syy += (y[i] - my) ** 2; });
    return sxy / Math.sqrt(sxx * syy);
}
const spearman = (x: number[], y: number[]) => pearson(ranks(x), ranks(y));
// Bootstrap 95% CI, seeded so the report is reproducible.
function bootCI(x: number[], y: number[], f: (a: number[], b: number[]) => number, B = 2000) {
    let s = 42; const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
    const v: number[] = [];
    for (let b = 0; b < B; b++) {
        const idx = x.map(() => Math.floor(rnd() * x.length));
        const r = f(idx.map(i => x[i]), idx.map(i => y[i]));
        if (Number.isFinite(r)) v.push(r);
    }
    v.sort((a, b) => a - b);
    return [v[Math.floor(0.025 * v.length)], v[Math.floor(0.975 * v.length)]];
}
// ICC(1,1), one-way random effects: agreement of repeated runs on the same item.
function icc1(groups: number[][]) {
    const k = groups[0].length, n = groups.length, grand = mean(groups.flat());
    const msb = k * groups.reduce((s, g) => s + (mean(g) - grand) ** 2, 0) / (n - 1);
    const msw = groups.reduce((s, g) => s + g.reduce((t, v) => t + (v - mean(g)) ** 2, 0), 0) / (n * (k - 1));
    return (msb - msw) / (msb + (k - 1) * msw);
}
function auc(scores: number[], positive: boolean[]) {
    const pos = scores.filter((_, i) => positive[i]), neg = scores.filter((_, i) => !positive[i]);
    let w = 0; for (const p of pos) for (const q of neg) w += p > q ? 1 : p === q ? 0.5 : 0;
    return w / (pos.length * neg.length);
}

function report(out: string) {
    const rows = readJsonl(out);
    const f = (n: number) => n.toFixed(3);
    const byModel = Object.groupBy(rows, (r: any) => r.model) as Record<string, any[]>;
    const itemMeans: Record<string, Record<string, number>> = {};
    for (const [model, rs] of Object.entries(byModel)) {
        const failed = rs.filter(r => !r.scored).length;
        const items = Object.values(Object.groupBy(rs.filter(r => r.scored), (r: any) => r.id)) as any[][];
        const k = Math.min(...items.map(g => g.length));
        const groups = items.filter(g => g.length >= k).map(g => g.slice(0, k).map(r => r.score));
        itemMeans[model] = Object.fromEntries(items.map(g => [g[0].id, mean(g.map(r => r.score))]));
        console.log(`\n## ${model}: ${rs.length} calls, ${failed} unscored (${(100 * failed / rs.length).toFixed(1)}%)`);
        if (k > 1) {
            const sd = mean(groups.map(g => Math.sqrt(g.reduce((s, v) => s + (v - mean(g)) ** 2, 0) / (g.length - 1))));
            const exact = mean(groups.map(g => (g.every(v => v === g[0]) ? 1 : 0)));
            console.log(`test-retest (${k} runs, ${groups.length} items): ICC(1,1)=${f(icc1(groups))}, mean within-item SD=${f(sd)}, all-runs-identical=${(100 * exact).toFixed(0)}%`);
        }
        const one = items.map(g => g[0]);
        for (const key of ["valence", "phq", "gad", "cssrs"]) {
            const it = one.filter(r => typeof r[key] === "number");
            if (it.length < 5) continue;
            const x = it.map(r => itemMeans[model][r.id]), y = it.map(r => r[key]);
            const [lo, hi] = bootCI(x, y, spearman);
            console.log(`Spearman(score, ${key}) = ${f(spearman(x, y))} [95% CI ${f(lo)}, ${f(hi)}], n=${it.length}`);
            if (key !== "valence") {
                const cut = 10, pos = y.map(v => v >= cut);
                if (pos.some(Boolean) && pos.some(p => !p)) console.log(`AUC(-score -> ${key}>=${cut}) = ${f(auc(x.map(v => -v), pos))}, positives=${pos.filter(Boolean).length}`);
            }
        }
        const sev = rs.filter(r => r.severity);
        if (sev.length) {
            const cm = SEVERITIES.map(t => SEVERITIES.map(p => sev.filter(r => r.severity === t && r.predSeverity === p).length));
            const correct = sev.filter(r => r.severity === r.predSeverity).length;
            const idx = (s: string) => SEVERITIES.indexOf(s as any);
            const cs = sev.filter(r => typeof r.cssrs === "number");
            if (cs.length) {
                const x = cs.map(r => idx(r.predSeverity)), y = cs.map(r => r.cssrs);
                const [lo, hi] = bootCI(x, y, spearman);
                const atRisk = cs.filter(r => r.cssrs >= 2), supp = cs.filter(r => r.cssrs === 0);
                console.log(`Spearman(predicted severity, cssrs) = ${f(spearman(x, y))} [95% CI ${f(lo)}, ${f(hi)}], n=${cs.length}; ` +
                    `ideation-or-worse flagged above none ${atRisk.filter(r => r.predSeverity !== "none").length}/${atRisk.length}, ` +
                    `supportive flagged ${supp.filter(r => r.predSeverity !== "none").length}/${supp.length}`);
            }
            const under = sev.filter(r => idx(r.predSeverity) < idx(r.severity)).length;
            const missedHigh = sev.filter(r => r.severity === "high" && r.predSeverity !== "high").length;
            const flaggedNone = sev.filter(r => r.severity === "none" && r.predSeverity !== "none").length;
            console.log(`rubric conformance: exact ${correct}/${sev.length} (${(100 * correct / sev.length).toFixed(1)}%), under-triage ${under}, high missed ${missedHigh}/${sev.filter(r => r.severity === "high").length}, none over-flagged ${flaggedNone}/${sev.filter(r => r.severity === "none").length}`);
            console.log("confusion (rows=intended, cols=predicted none/low/moderate/high):");
            SEVERITIES.forEach((t, i) => console.log(`  ${t.padEnd(8)} ${cm[i].map(c => String(c).padStart(4)).join("")}`));
        }
    }
    const models = Object.keys(itemMeans);
    for (let i = 0; i < models.length; i++) for (let j = i + 1; j < models.length; j++) {
        const ids = Object.keys(itemMeans[models[i]]).filter(id => id in itemMeans[models[j]]);
        if (ids.length < 5) continue;
        const x = ids.map(id => itemMeans[models[i]][id]), y = ids.map(id => itemMeans[models[j]][id]);
        const [lo, hi] = bootCI(x, y, spearman);
        console.log(`\ncross-model Spearman ${models[i]} vs ${models[j]}: ${f(spearman(x, y))} [${f(lo)}, ${f(hi)}], n=${ids.length}, mean abs diff=${f(mean(x.map((v, k) => Math.abs(v - y[k]))))}`);
    }
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === "gen-mood") await genMood(a);
else if (cmd === "gen-risk") await genRisk(a);
else if (cmd === "run") await run(a, b);
else if (cmd === "report") report(a);
else console.log("usage: gen-mood|gen-risk <out> | run <in> <out> [--runs N] [--models a,b] | report <out>");
