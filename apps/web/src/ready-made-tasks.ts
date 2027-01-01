import type { McpPreset } from "@carl/core";

type Repeat = "weekdays" | "daily" | "1" | "2" | "3" | "4" | "5" | "6" | "0";

export interface ReadyMadeTask {
  readonly id: string;
  readonly title: string;
  readonly about: string;
  /** Any one of these does the job. Empty when the task needs no other tool. */
  readonly tools: readonly McpPreset[];
  readonly repeat: Repeat;
  readonly time: string;
  readonly prompt: string;
  /** The task is better with each of its tools, so the form picks every one the member has. */
  readonly together?: true;
  /** Pointless outside a channel, so the form starts there. */
  readonly team?: true;
}

/**
 * A scheduled run can't read Slack history, and a member may have only one of the tools, so every
 * task here works from any single one. Each prompt only reads, and says what to post when there is
 * nothing.
 */
export const readyMadeTasks: readonly ReadyMadeTask[] = [
  {
    id: "standup",
    title: "Daily standup",
    team: true,
    about: "Asks the team what they’re working on, so everyone can reply in one thread.",
    tools: [],
    repeat: "weekdays",
    time: "09:00",
    prompt:
      "Write a short, friendly standup message for the team. Ask everyone to reply in this thread with what they finished yesterday, what they’re doing today, and anything blocking them. Keep it under 50 words.",
  },
  {
    id: "weekly-wins",
    title: "Friday wins",
    team: true,
    about: "Ends the week by asking everyone to share something that went well.",
    tools: [],
    repeat: "5",
    time: "15:00",
    prompt:
      "Write a short, upbeat end-of-week message. Ask everyone to reply in this thread with one win from this week and one person they’d like to thank. Keep it under 40 words and vary the wording each week.",
  },
  {
    id: "weekly-pulse",
    title: "Weekly pulse",
    about: "GitHub work and Stripe money in one short summary with a chart, from what you connect.",
    tools: ["github", "stripe"],
    together: true,
    repeat: "5",
    time: "16:00",
    prompt:
      "Write our weekly pulse for the last 7 days, compared with the 7 days before. From GitHub: pull requests merged, issues opened and closed, and anything stuck. From Stripe: successful payments, new and cancelled subscriptions, and unpaid invoices. Use only the connections this task has. If GitHub or Stripe is not connected, or a number can’t be read in full, say so plainly and never guess. Keep it under 150 words, with one chart of the most useful numbers. If you can’t make a chart, say so. Only read, don’t change anything.",
  },
  {
    id: "project-update",
    title: "Weekly project update",
    about: "What got done, what’s in progress and what’s stuck.",
    tools: ["linear", "atlassian", "asana", "clickup", "monday-com"],
    repeat: "1",
    time: "09:00",
    prompt:
      "Summarize our work from the last 7 days. List what was finished, what is in progress and who has it, and what is overdue or blocked. Group by project, link each item, and keep it to the 15 that matter most. Only read, don’t change anything. If nothing moved, say so in one line.",
  },
  {
    id: "overdue-work",
    title: "Overdue work check",
    about: "Points out late tasks and ones nobody has picked up.",
    tools: ["linear", "atlassian", "asana", "clickup", "monday-com"],
    repeat: "weekdays",
    time: "09:30",
    prompt:
      "Find open work that is past its due date, and high-priority work that nobody is assigned to. List up to 10 items with the owner, how late each one is, and a link. Only read, don’t change anything. If there is nothing, say everything is on track in one line.",
  },
  {
    id: "pull-requests",
    title: "Pull requests waiting",
    about: "Lists code changes that still need someone to review them.",
    tools: ["github"],
    repeat: "weekdays",
    time: "10:00",
    prompt:
      "Find open pull requests in our repositories that are waiting for a review. List the oldest first with the title, author, how many days it has waited, and a link. Skip drafts and show at most 10. Only read, don’t change anything. If there are none, say so in one line.",
  },
  {
    id: "new-errors",
    title: "New errors overnight",
    about: "The app errors that started or got worse since yesterday.",
    tools: ["sentry"],
    repeat: "weekdays",
    time: "08:30",
    prompt:
      "Find errors that are new or happening much more often in the last 24 hours. List the 5 that affect the most people with what breaks, how many people are affected, and a link. Only read, don’t change anything. If nothing stands out, say so in one line.",
  },
  {
    id: "revenue",
    title: "Weekly revenue",
    about: "Payments, new and cancelled subscriptions, and unpaid invoices.",
    tools: ["stripe"],
    repeat: "1",
    time: "08:30",
    prompt:
      "Summarize the last 7 days: successful payments, new subscriptions, cancelled subscriptions, and unpaid invoices. Start with the totals, then list the 5 biggest unpaid invoices. Only report numbers you found, and say if any part is incomplete. Only read, don’t change anything.",
  },
  {
    id: "sales-pipeline",
    title: "Sales pipeline review",
    about: "Deals closing soon, and deals that have gone quiet.",
    tools: ["hubspot", "attio", "pipedrive", "close-crm"],
    repeat: "1",
    time: "09:00",
    prompt:
      "Review our open deals. List the ones due to close in the next 14 days, and the ones with no activity for 14 days or more, with the owner, value and last activity. Show at most 10 of each. Only read, don’t change anything. If a list is empty, say so.",
  },
  {
    id: "customer-feedback",
    title: "Customer feedback themes",
    about: "What customers asked about or complained about most this week.",
    tools: ["intercom"],
    repeat: "5",
    time: "10:00",
    prompt:
      "Read customer conversations from the last 7 days and find the 5 most common themes. For each one, say roughly how many conversations mention it, describe it in a sentence, and link two examples. Leave out customers’ personal details. Only read, don’t change anything.",
  },
  {
    id: "product-numbers",
    title: "Weekly product numbers",
    about: "How many people used your product, and what changed.",
    tools: ["posthog", "amplitude", "mixpanel"],
    repeat: "1",
    time: "09:00",
    prompt:
      "Report how many people used our product in the last 7 days and compare it with the 7 days before. Include sign-ups and the most used features if we track them. Point out anything that changed by more than 20%. Only report numbers you found. Only read, don’t change anything.",
  },
  {
    id: "today",
    title: "Your day ahead",
    about: "Today’s meetings, clashes and free time, sent only to you.",
    tools: ["google-calendar"],
    repeat: "weekdays",
    time: "08:00",
    prompt:
      "List my meetings for today in order, with the time, who is attending and any link to join. Point out clashes and my longest free block. Only read, don’t change anything. If my day is clear, say so in one line.",
  },
  {
    id: "inbox",
    title: "Emails that need you",
    about: "Emails still waiting for your reply, sent only to you.",
    tools: ["gmail"],
    repeat: "weekdays",
    time: "08:30",
    prompt:
      "Look at emails I received in the last 24 hours and find the ones that need a reply or a decision from me. List up to 10 with the sender, what they need and any deadline. Skip newsletters and automatic emails. Only read, don’t send or change anything. If nothing needs me, say so in one line.",
  },
];

/** A blank form, where any connected tool can be picked. */
export const ownTask: ReadyMadeTask = {
  id: "own",
  title: "Your own task",
  about: "Describe anything you’d like Carl to do again and again.",
  tools: [],
  repeat: "weekdays",
  time: "09:00",
  prompt: "",
};

const everyDay = [0, 1, 2, 3, 4, 5, 6];
export const repeats: readonly {
  readonly value: Repeat;
  readonly label: string;
  readonly days: number[];
}[] = [
  { value: "weekdays", label: "Every weekday", days: [1, 2, 3, 4, 5] },
  { value: "daily", label: "Every day", days: everyDay },
  { value: "1", label: "Every Monday", days: [1] },
  { value: "2", label: "Every Tuesday", days: [2] },
  { value: "3", label: "Every Wednesday", days: [3] },
  { value: "4", label: "Every Thursday", days: [4] },
  { value: "5", label: "Every Friday", days: [5] },
  { value: "6", label: "Every Saturday", days: [6] },
  { value: "0", label: "Every Sunday", days: [0] },
];
