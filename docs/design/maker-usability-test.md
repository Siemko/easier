# Maker usability test: deploy, share, understand state (issue #15)

A script for the issue's acceptance check: **a first-time maker deploys and shares an app without help.** Run it with
3–5 people who don't write code for a living (ops, marketing, PMs, founders who build with AI tools). One person at a
time, 30 minutes each, on a video call with screen sharing, or in person.

## Before each session

- A fresh account for the participant (dev sign-in, or a new Google account on staging), with **no apps** and nothing
  shared with them. Use staging, never production.
- On their computer, a folder called `team-lunch` holding a small website: an `index.html` (any page works; the
  starter "Static page" is fine) and a `style.css`. Also put a `team-lunch.zip` of it on the desktop.
- A second folder, `leaky-page`, whose `index.html` has a fake key on line 2 (`const key = "AKIA` followed by 16
  capital letters `"`), to see how they recover from a refused deploy.
- A second test account (call it "Sarah"), at the same company domain, that you control.
- Recording on (with consent), and a notes sheet with the table at the end of this page.

## What to say at the start

> "We're testing the product, not you; nothing you do is wrong. Please think aloud: say what you're looking for, what
> you expect to happen, and what surprises you. I can't help during the tasks, but I'll answer everything at the end."

Don't explain Easier beyond: *"It puts small web apps online, privately, and lets you share them like a Google Doc."*

## Tasks

Read each task aloud, exactly as written. Start the timer when you finish reading. Stop it when they finish or give up,
or after the time limit. Note where they look first, any hesitation over 10 seconds, and their words.

1. **Deploy** (limit 5 min). *"Your team-lunch folder is a small website. Put it online with Easier."*
   - Success: the app page opens, and they can say it is live.
   - Watch: do they drag the folder onto the page, or look for a button? Do they notice the name field? Do they read
     the progress line?
2. **Recover** (limit 4 min). *"Now put the leaky-page folder online too."*
   - Success: they read the message, find line 2 of `index.html`, remove the key and deploy again, without your help.
   - Watch: do they understand what a "password or API key" is here, and where secrets go instead?
3. **Share with one person** (limit 4 min). *"Let Sarah (sarah@…) open team-lunch, and send her the link."*
   - Success: Sarah is added, and the link is on their clipboard (have them paste it into the chat).
   - Watch: what they pick at "Who should open this?"; whether they find the copy button in the success message.
4. **Check before sending** (limit 3 min). *"Before you send it to Tom (tom@gmail.com), find out whether Tom will be
   able to open it."*
   - Success: they use "See it as someone else", and can say Tom will see a "You need access" page.
5. **Share with the company** (limit 3 min). *"Actually, everyone at your company should be able to open team-lunch."*
   - Success: general access is "Anyone at <domain>", **saved**.
   - Watch: do they miss the Save button after picking the option?
6. **Read the state** (limit 2 min). Before this task, put one of their apps to sleep (or use a database app that has
   slept). *"Is anything wrong with your apps right now? What happens if Sarah opens this one now?"*
   - Success: they say it's asleep and wakes in about a minute; nothing is broken.
7. **Open as Sarah** (no limit, you do this). Sign in as Sarah in another browser and open the link they sent. Ask:
   *"Is this what you expected Sarah to see?"*

## After the tasks (5 min)

- "What was the most confusing moment?"
- "If you could change one thing, what would it be?"
- "How would you describe Easier to a colleague?"
- Single Ease Question for tasks 1 and 3: "Overall, how easy or difficult was this task?" (1 very difficult – 7 very
  easy).

## Notes sheet (one row per participant and task)

| Participant | Task | Done? (yes / with hint / no) | Time | First place they looked | Hesitations & quotes |
| ----------- | ---- | ---------------------------- | ---- | ----------------------- | -------------------- |
|             | 1    |                              |      |                         |                      |

## After all sessions

1. List every problem that stopped or slowed someone, with how many participants hit it.
2. Rank them: blocked a task > needed a hint > slowed them down > cosmetic. Within a rank, by how many people hit it.
3. File the top issues against #15 (one issue each, with the quotes and the clip timestamps); fix the top three before
   calling the acceptance met.
4. The acceptance holds when at least 4 of 5 participants (or all of 3) complete tasks 1 and 3 without a hint.
