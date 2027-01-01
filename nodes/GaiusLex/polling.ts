import { setTimeout as sleep } from 'timers/promises';
import type { IDataObject } from 'n8n-workflow';
import type { ApiResponse, OperationContext } from './context';

/** Temporary answers that say nothing about the job itself. */
const TRANSIENT_STATUS_CODES = [429, 502, 503, 504];
const MAX_TRANSIENT_FAILURES = 5;

export type Poll = {
	/** Shown in error messages, e.g. `Upload 6a0f…`. */
	label: string;
	path: string;
	/** Returns the result once the job has ended, `undefined` while it runs, and throws if it failed. */
	read: (response: ApiResponse) => IDataObject | undefined;
};

/** Polls a job until it ends, honouring the node's poll interval and maximum wait. */
export async function waitUntilDone(op: OperationContext, poll: Poll): Promise<IDataObject> {
	const intervalMs = op.number('pollInterval', 'Poll Interval', 1, 300) * 1000;
	const maxWaitMinutes = op.number('maxWait', 'Maximum Wait', 0.1, 1440);
	const deadline = Date.now() + maxWaitMinutes * 60_000;
	const abortSignal = op.ctx.getExecutionCancelSignal();
	let transientFailures = 0;

	for (;;) {
		let delayMs = intervalMs;
		let response: ApiResponse | undefined;
		try {
			response = await op.send({ method: 'GET', path: poll.path });
		} catch (error) {
			// A dropped connection must not lose a job that has been running for minutes.
			transientFailures += 1;
			if (transientFailures > MAX_TRANSIENT_FAILURES) throw error;
		}

		if (response && TRANSIENT_STATUS_CODES.includes(response.statusCode)) {
			transientFailures += 1;
			if (transientFailures > MAX_TRANSIENT_FAILURES) throw op.httpError(`GET ${poll.path}`, response);
			const retryAfterMs = Number(response.headers?.['retry-after']) * 1000;
			if (retryAfterMs > 0) delayMs = Math.max(intervalMs, retryAfterMs);
		} else if (response) {
			transientFailures = 0;
			if (response.statusCode < 200 || response.statusCode >= 300) {
				throw op.httpError(`GET ${poll.path}`, response);
			}
			const result = poll.read(response);
			if (result !== undefined) return result;
		}

		if (Date.now() + delayMs > deadline) {
			throw op.error(
				`${poll.label} did not finish within ${maxWaitMinutes} min`,
				'The job keeps running in Gaius-Lex. Increase "Maximum Wait", or read the result later with the matching status operation.',
			);
		}
		await sleep(delayMs, undefined, { signal: abortSignal });
	}
}

/** `/poll/{request_id}` endpoints: 202 while the job runs, 200 with the result. */
export function requestPoll(basePath: string, requestId: string): Poll {
	return {
		label: `Request ${requestId}`,
		path: `${basePath}/${encodeURIComponent(requestId)}`,
		read: (response) => (response.statusCode === 202 ? undefined : response.body),
	};
}

type UploadedFile = { name: string; status: string; error?: string | null };

export function uploadPoll(op: OperationContext, requestId: string): Poll {
	return {
		label: `Upload ${requestId}`,
		path: `/api/v2/files/uploads/${encodeURIComponent(requestId)}`,
		read: ({ body }) => {
			const files = (body.files ?? []) as UploadedFile[];
			const locked = files.filter((file) => file.status === 'password_required');
			if (locked.length) {
				throw op.error(`Upload ${requestId}: password-protected file: ${locked.map((file) => file.name).join(', ')}`);
			}
			if (body.status === 'pending' || body.status === 'processing') return undefined;

			const failed = files.filter((file) => file.status !== 'done');
			if (body.status !== 'done' || failed.length) {
				const reasons = failed.map((file) => `${file.name} (${file.error || file.status})`).join(', ');
				throw op.error(`Upload ${requestId} ended as ${body.status}${reasons ? `: ${reasons}` : ''}`);
			}
			return body;
		},
	};
}

export function toolRunPoll(op: OperationContext, toolId: string, runId: string): Poll {
	return {
		label: `Tool run ${runId}`,
		path: `/api/v1/tool-api/${encodeURIComponent(toolId)}/runs/${encodeURIComponent(runId)}`,
		read: ({ body }) => {
			if (body.status === 'queued' || body.status === 'running') return undefined;
			if (body.status === 'failed' || body.status === 'cancelled') {
				const error = (body.error ?? {}) as IDataObject;
				const reason = [error.code, error.message].filter(Boolean).join(' - ');
				throw op.error(`Tool run ${runId} ${body.status}${reason ? `: ${reason}` : ''}`);
			}
			return body; // succeeded or waiting_for_user
		},
	};
}
