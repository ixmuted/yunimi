import type { ThinkingLevel } from '../../config/models.config.js';

export interface BatchRequestItem {
  customId: string;
  systemInstruction?: string;
  prompt: string;
  thinkingLevel?: ThinkingLevel;
}

export type BatchJobState =
  | 'JOB_STATE_PENDING'
  | 'JOB_STATE_RUNNING'
  | 'JOB_STATE_SUCCEEDED'
  | 'JOB_STATE_FAILED'
  | 'JOB_STATE_CANCELLED';

export interface BatchJobHandle {
  jobName: string;
  state: BatchJobState;
  createdAt: Date;
  completedAt?: Date;
  outputUri?: string;
  errorMessage?: string;
}

export interface FlexJobRequest {
  systemInstruction: string;
  prompt: string;
  thinkingLevel: ThinkingLevel;
  background?: boolean;
  webhookMetadata?: Record<string, string>;
}

export interface FlexJobHandle {
  interactionId: string;
  status: string;
}

export interface IBatchPort {
  submitBatch(
    displayName: string,
    items: BatchRequestItem[],
  ): Promise<BatchJobHandle>;
  getBatchStatus(jobName: string): Promise<BatchJobHandle>;
  submitFlexInteraction(request: FlexJobRequest): Promise<FlexJobHandle>;
}
