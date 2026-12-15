import {
  ConflictException,
  CreateScheduleCommand,
  DeleteScheduleCommand,
  ListSchedulesCommand,
  ResourceNotFoundException,
  SchedulerClient,
  UpdateScheduleCommand,
  type CreateScheduleCommandInput,
} from "@aws-sdk/client-scheduler";
import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { CronQueue, CronSchedulerAws, CronSchedulerConfig, ScheduleDefinition } from "./cron-scheduler.ts";

/**
 * The scheduler's AWS side, as the control plane's own task role (docs/operations/crons.md): schedules in the
 * control-plane stack's schedule group, sending each firing to its runs queue as the schedules' role, and the queues
 * the control plane reads. EventBridge retries a delivery for up to 5 minutes, then sends it to the dead-letter queue.
 */
export function createCronSchedulerAws(config: CronSchedulerConfig): CronSchedulerAws {
  // The SDK has no default timeout; long polling waits up to 20 s.
  const scheduler = new SchedulerClient({
    region: config.region,
    requestHandler: { connectionTimeout: 3_000, requestTimeout: 15_000 },
  });
  const sqs = new SQSClient({
    region: config.region,
    requestHandler: { connectionTimeout: 3_000, requestTimeout: 30_000 },
  });
  const queueUrl = (queue: CronQueue) => (queue === "runs" ? config.queueUrl : config.deadLetterQueueUrl);

  const input = (d: ScheduleDefinition): CreateScheduleCommandInput => ({
    Name: d.name,
    GroupName: config.scheduleGroup,
    ScheduleExpression: d.expression,
    ScheduleExpressionTimezone: d.timezone,
    Description: d.description,
    State: "ENABLED",
    // At the scheduled time, not within a window.
    FlexibleTimeWindow: { Mode: "OFF" },
    Target: {
      Arn: config.queueArn,
      RoleArn: config.schedulerRoleArn,
      Input: d.input,
      RetryPolicy: { MaximumEventAgeInSeconds: 300, MaximumRetryAttempts: 10 },
      DeadLetterConfig: { Arn: config.deadLetterQueueArn },
    },
  });

  return {
    async putSchedule(definition, signal) {
      try {
        await scheduler.send(new UpdateScheduleCommand(input(definition)), { abortSignal: signal as never });
        return;
      } catch (err) {
        if (!(err instanceof ResourceNotFoundException)) throw err;
      }
      try {
        await scheduler.send(new CreateScheduleCommand(input(definition)), { abortSignal: signal as never });
      } catch (err) {
        // Created meanwhile (another task, or a retried call that went through): replace its definition.
        if (!(err instanceof ConflictException)) throw err;
        await scheduler.send(new UpdateScheduleCommand(input(definition)), { abortSignal: signal as never });
      }
    },
    async deleteSchedule(name, signal) {
      try {
        await scheduler.send(new DeleteScheduleCommand({ Name: name, GroupName: config.scheduleGroup }), {
          abortSignal: signal as never,
        });
      } catch (err) {
        if (!(err instanceof ResourceNotFoundException)) throw err;
      }
    },
    async listSchedules(signal) {
      const names: string[] = [];
      let next: string | undefined;
      do {
        const page = await scheduler.send(
          new ListSchedulesCommand({ GroupName: config.scheduleGroup, MaxResults: 100, NextToken: next }),
          { abortSignal: signal as never },
        );
        for (const s of page.Schedules ?? []) if (s.Name) names.push(s.Name);
        next = page.NextToken;
      } while (next && !signal.aborted);
      return names;
    },
    async receive(queue, max, waitSeconds, signal) {
      const out = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl(queue),
          MaxNumberOfMessages: Math.max(1, Math.min(10, max)),
          WaitTimeSeconds: waitSeconds,
          // On the dead-letter queue, EventBridge Scheduler's attributes say why a firing wasn't delivered.
          ...(queue === "dead" ? { MessageAttributeNames: ["All"] } : {}),
        }),
        { abortSignal: signal as never },
      );
      return (out.Messages ?? [])
        .filter((m) => m.ReceiptHandle)
        .map((m) => {
          const attributes: Record<string, string> = {};
          for (const [key, value] of Object.entries(m.MessageAttributes ?? {})) {
            if (value.StringValue !== undefined) attributes[key] = value.StringValue;
          }
          return { body: m.Body ?? "", receiptHandle: m.ReceiptHandle!, attributes };
        });
    },
    async deleteMessage(queue, receiptHandle) {
      await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl(queue), ReceiptHandle: receiptHandle }));
    },
  };
}
