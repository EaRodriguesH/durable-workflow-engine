export class WorkflowError extends Error {
  public readonly statusCode: number;
  public readonly errorType: string;
  public readonly title: string;

  public constructor(
    message: string,
    options: { statusCode?: number; errorType?: string; title?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.statusCode = options.statusCode ?? 500;
    this.errorType = options.errorType ?? "urn:durable-workflow:error:internal";
    this.title = options.title ?? "Internal Workflow Error";
  }
}

export class ValidationError extends WorkflowError {
  public constructor(message: string, cause?: unknown) {
    super(message, {
      statusCode: 400,
      errorType: "urn:durable-workflow:error:validation",
      title: "Validation Error",
      cause,
    });
  }
}

export class NotFoundError extends WorkflowError {
  public constructor(message: string) {
    super(message, {
      statusCode: 404,
      errorType: "urn:durable-workflow:error:not-found",
      title: "Not Found",
    });
  }
}

export class ConflictError extends WorkflowError {
  public constructor(message: string) {
    super(message, {
      statusCode: 409,
      errorType: "urn:durable-workflow:error:conflict",
      title: "Conflict",
    });
  }
}

export class NonRetryableError extends WorkflowError {
  public constructor(message: string) {
    super(message, {
      statusCode: 422,
      errorType: "urn:durable-workflow:error:non-retryable",
      title: "Non-Retryable Step Error",
    });
  }
}

export class StepTimeoutError extends WorkflowError {
  public constructor(stepName: string, timeoutMs: number) {
    super(`Step "${stepName}" timed out after ${timeoutMs}ms`, {
      statusCode: 504,
      errorType: "urn:durable-workflow:error:step-timeout",
      title: "Step Timeout",
    });
  }
}

export class WorkflowCancelledError extends WorkflowError {
  public constructor(executionId: string) {
    super(`Workflow execution "${executionId}" was cancelled`, {
      statusCode: 409,
      errorType: "urn:durable-workflow:error:cancelled",
      title: "Workflow Cancelled",
    });
  }
}

/**
 * Special error used in crash-recovery tests to simulate an abrupt process crash (SIGKILL)
 * without letting the engine mark the workflow as FAILED or run compensations.
 */
export class ProcessCrashSimulationError extends Error {
  public constructor(message = "Simulated abrupt worker crash") {
    super(message);
    this.name = "ProcessCrashSimulationError";
  }
}
