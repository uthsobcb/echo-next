import { NextResponse } from "next/server";
import { connect } from "@/app/lib/mongodb";
import { auth } from "@/app/lib/auth";
import Mood from "@/app/models/Mood";
import Todo from "@/app/models/Todo";
import UserModel from "@/app/models/User";
import { encrypt } from "@/app/lib/encryption";
import { recordRiskFlagAndMaybeNotify } from "@/app/lib/safety";
import { openrouter } from "@/app/lib/openrouter";
import { checkAiQuota } from "@/app/lib/rateLimit";
import { SUPPORT_MODES, SupportMode, moodSystemPrompt, normalizeRisk, normalizeStatus, extractJson, normalizeMood } from "@/app/lib/moodNormalize";

export async function POST(req: Request) {
    try {

        const { content, imgUrl, supportMode: rawSupportMode, allowGrowthAnalysis: rawAllowGrowthAnalysis } = await req.json();
        if (!content) {
            return NextResponse.json({ error: "Journal entry is required." }, { status: 400 });
        }

        const supportMode: SupportMode = SUPPORT_MODES.includes(rawSupportMode) ? rawSupportMode : "reflect";
        const allowGrowthAnalysis = supportMode !== "listen" && rawAllowGrowthAnalysis !== false;


        await connect();
        const session = await auth();
        const user = session?.user;

        if (!user) {
            return NextResponse.json({ error: "Unauthorized Request" }, { status: 401 });
        }

        if (!(await checkAiQuota(user.id, "mood", 60))) {
            return NextResponse.json({ error: "Daily AI limit reached. Please try again tomorrow." }, { status: 429 });
        }







        interface TodoItem {
            todo: string;
            type: string;
            status: string;
        }

        let mood: string | undefined, parsedMood: any, todos: TodoItem[] = [];
        let risk: { severity: "none" | "low" | "moderate" | "high"; indicators: string[] } = { severity: "none", indicators: [] };
        if (supportMode === "listen") {
            mood = JSON.stringify({ mood: { label: "Private", score: 0, comment: "Saved privately. Echo is listening without analyzing this entry." }, todo: [], risk: { severity: "none", indicators: [] } });
            parsedMood = { label: "Private", score: 0, comment: "Saved privately. Echo is listening without analyzing this entry." };
        } else try {
            const completion = await openrouter.chat.completions.create({
                model: process.env.AI_MODEL || "openai/gpt-4o-mini",
                response_format: { type: "json_object" },
                messages: [
                    {
                        role: "system",
                        content: moodSystemPrompt(supportMode)
                    },
                    {
                        role: "user",
                        content: `Analyze the following journal entry and provide the requested JSON response:\n\n"${content}"`
                    },
                ],
            });
            mood = completion.choices[0]?.message?.content?.trim();
        } catch (error) {
            console.error("Error with OpenRouter API:", error);
            return NextResponse.json({ error: "Failed to process mood analysis." }, { status: 500 });
        }

        try {
            const jsonStr = typeof mood === "string" ? extractJson(mood) : JSON.stringify(mood);
            const raw = JSON.parse(jsonStr);

            const rawTodos = Array.isArray(raw.todo) ? raw.todo
                : Array.isArray(raw.todos) ? raw.todos
                : [];

            parsedMood = normalizeMood(raw.mood ?? raw);

            risk = normalizeRisk(raw.risk);

            todos = rawTodos.map((item: any) => ({
                todo: item.todo || item.task || '',
                type: item.type || 'general',
                status: normalizeStatus(item.status || 'pending'),
            })).filter((item: TodoItem) => item.todo.trim() !== '');

        } catch (error) {
            console.error("Error parsing mood:", error);
            parsedMood = { label: "Unknown", score: 0, comment: "No valid response received." };
        }
        // const parsedMood = typeof mood === "string" ? JSON.parse(mood) : mood;

        if (!mood) {
            return NextResponse.json({ error: "Failed to detect mood." }, { status: 500 });
        }

        await connect();

        const dbUser = await UserModel.findById(user?.id);
        if (!dbUser) {
            return NextResponse.json({ error: "User not found." }, { status: 404 });
        }

        const userTimezone = dbUser.timezone || "UTC";

        // Gamification Logic
        const now = new Date();
        const currentDateStr = new Intl.DateTimeFormat('en-CA', { timeZone: userTimezone }).format(now);

        let newStreak = dbUser.currentStreak || 0;
        let maxStreak = dbUser.maxStreak || 0;
        let totalXp = dbUser.totalXp || 0;
        let milestoneMessage = null;

        if (!dbUser.lastEntryDate) {
            newStreak = 1;
            totalXp += 10;
        } else {
            const lastEntryStr = new Intl.DateTimeFormat('en-CA', { timeZone: userTimezone }).format(dbUser.lastEntryDate);

            const currentDt = new Date(currentDateStr);
            const lastDt = new Date(lastEntryStr);
            const diffTime = currentDt.getTime() - lastDt.getTime();
            const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

            if (diffDays === 0) {
                totalXp += 10;
            } else if (diffDays === 1) {
                newStreak += 1;
                totalXp += 10;
                if (newStreak % 7 === 0) {
                    totalXp += 50;
                    milestoneMessage = `Wow! ${newStreak} Day Streak! +50 Bonus XP!`;
                }
            } else {
                newStreak = 1;
                totalXp += 10;
            }
        }

        maxStreak = Math.max(maxStreak, newStreak);

        dbUser.currentStreak = newStreak;
        dbUser.maxStreak = maxStreak;
        dbUser.totalXp = totalXp;
        dbUser.lastEntryDate = now;
        await dbUser.save();

        const encryptedContent = encrypt(content);

        const newMood = new Mood({
            userId: user?.id,
            mood: parsedMood?.label,
            score: parsedMood?.score,
            comment: parsedMood?.comment,
            content: encryptedContent,
            imgUrl: imgUrl || "",
            // todo: parsedMood?.todo,
            riskSeverity: risk.severity,
            supportMode,
            aiAnalyzed: supportMode !== "listen",
            allowGrowthAnalysis,
            createdAt: new Date(),
        });
        await newMood.save();

        await recordRiskFlagAndMaybeNotify({
            userId: user.id,
            moodEntryId: newMood._id,
            severity: risk.severity,
            indicators: risk.indicators,
        });

        let savedTodos: TodoItem[] = [];
        if (todos.length > 0) {
            try {
                const newTodo = todos.map(item => ({
                    userId: user?.id,
                    todo: item.todo,
                    type: item.type,
                    status: item.status,
                }));
                await Todo.insertMany(newTodo);
                savedTodos = todos;
            } catch (todoError) {
                console.error("Error saving todos:", todoError);
            }
        }

        return NextResponse.json({
            message: "Mood saved successfully.",
            mood: parsedMood.label,
            comment: parsedMood.comment,
            score: parsedMood.score,
            todo: savedTodos,
            risk: { severity: risk.severity },
            streakData: {
                streak: newStreak,
                totalXp,
                milestoneReached: !!milestoneMessage,
                milestoneMessage: milestoneMessage ?? null,
            }
        });

    } catch (error) {
        console.error("Error in mood route:", error);
        return NextResponse.json({ error: "Internal server error." }, { status: 500 });
    }
}
