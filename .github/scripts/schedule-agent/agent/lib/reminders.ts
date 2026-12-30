import { postgresSchedules } from "@eve-plus/postgres-schedules";

export const timers = postgresSchedules({
  connectionString: process.env.SCHEDULE_TEST_DATABASE_URL,
});
export const owner = {
  principalType: "user",
  principalId: "example",
  authenticator: "fixture",
  attributes: {},
} as const;
