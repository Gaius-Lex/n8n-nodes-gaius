import { randomUUID } from 'crypto';
import type { IDataObject } from 'n8n-workflow';
import type { OperationContext } from './context';
import { waitUntilDone, type Poll } from './polling';

const SESSIONS_PATH = '/api/v2/chat-sessions';

type Message = { message_id: string; format: string; content: unknown; metadata?: IDataObject };
type Turn = { id: string; status: string; messages: Message[] };
type Session = IDataObject & { id: string; active_turn_id?: string | null; turns: Turn[] };

export function sessionPath(sessionId: string): string {
	return `${SESSIONS_PATH}/${encodeURIComponent(sessionId)}`;
}

function turnPath(sessionId: string, turnId: string): string {
	return `${sessionPath(sessionId)}/turns/${encodeURIComponent(turnId)}`;
}

function isPendingQuestion(message: Message): boolean {
	return (
		['question', 'research_approval'].includes(message.format) &&
		(message.content as IDataObject | null)?.resolution === 'pending'
	);
}

/** The API requires the ETag of the current session revision for every change to a conversation. */
async function readSession(op: OperationContext, sessionId: string): Promise<{ session: Session; etag: string }> {
	const { body, headers } = await op.call<Session>({ method: 'GET', path: sessionPath(sessionId) });
	if (!headers.etag) throw op.error(`Gaius-Lex returned no ETag for chat session ${sessionId}`);
	return { session: body, etag: headers.etag };
}

function currentTurnId(op: OperationContext, session: Session): string {
	// A very short turn may already have ended, so fall back to the newest one.
	const turnId = session.active_turn_id || session.turns[session.turns.length - 1]?.id;
	if (!turnId) throw op.error(`Chat session ${session.id} has no messages yet`);
	return turnId;
}

/** A flat result that is easy to use in the next node; `messages` keeps the full API data. */
function summarizeTurn(session: Session, turn: Turn): IDataObject {
	const answer = turn.messages
		.filter((message) => message.format === 'markdown')
		.map((message) => String(message.content))
		.join('\n\n');
	const question = turn.messages.find(isPendingQuestion);
	return {
		session_id: session.id,
		turn_id: turn.id,
		status: turn.status,
		answer,
		pending_question: question
			? { message_id: question.message_id, format: question.format, ...(question.content as IDataObject) }
			: null,
		messages: turn.messages as unknown as IDataObject[],
	};
}

function turnPoll(op: OperationContext, sessionId: string, turnId: string): Poll {
	return {
		label: `Chat turn ${turnId} (session ${sessionId})`,
		path: sessionPath(sessionId),
		read: ({ body }) => {
			const session = body as Session;
			const turn = session.turns.find(({ id }) => id === turnId);
			if (!turn) throw op.error(`Turn ${turnId} was not found in chat session ${sessionId}`);
			if (turn.status === 'streaming') return undefined;
			if (turn.status === 'waiting_for_user') {
				// Right after an answer the turn can still be paused with no question left.
				return turn.messages.some(isPendingQuestion) ? summarizeTurn(session, turn) : undefined;
			}
			if (turn.status !== 'complete') {
				const failure = turn.messages.find((message) => message.format === 'error')?.content as IDataObject | undefined;
				throw op.error(`Chat turn ${turnId} ${turn.status}${failure?.message ? `: ${failure.message}` : ''}`);
			}
			return summarizeTurn(session, turn);
		},
	};
}

async function finish(op: OperationContext, session: Session, turnId?: string): Promise<IDataObject> {
	if (!op.bool('waitForCompletion')) return session;
	return await waitUntilDone(op, turnPoll(op, session.id, turnId ?? currentTurnId(op, session)));
}

function turnInput(op: OperationContext, content: string): IDataObject {
	const profileId = op.text('profileId', 'Profile ID', 256).trim();
	return {
		content,
		attachments: op.list('attachmentFileIds', 'Attachment File IDs').map((fileId) => ({ fileId })),
		skills: op.jsonArray('skillsJson', 'Skills'),
		source_filters: op.jsonObject('sourceFiltersJson', 'Source Filters'),
		...(profileId ? { profile_id: profileId } : {}),
	};
}

export async function createSession(op: OperationContext): Promise<IDataObject> {
	const title = op.text('title', 'Title', 200).trim();
	const content = op.required('message', 'Message');
	const body: IDataObject = { first_turn: turnInput(op, content) };
	if (title) body.title = title;
	const response = await op.call<Session>({
		method: 'POST',
		path: `${SESSIONS_PATH}/`,
		body,
		headers: { 'Idempotency-Key': randomUUID() },
	});
	return await finish(op, response.body);
}

export async function sendMessage(op: OperationContext): Promise<IDataObject> {
	const sessionId = op.uuid('sessionId', 'Session ID');
	const body = turnInput(op, op.required('message', 'Message'));
	const { etag } = await readSession(op, sessionId);
	const response = await op.call<Session>({
		method: 'POST',
		path: `${sessionPath(sessionId)}/turns`,
		body,
		headers: { 'Idempotency-Key': randomUUID(), 'If-Match': etag },
	});
	return await finish(op, response.body);
}

export async function waitForAnswer(op: OperationContext): Promise<IDataObject> {
	const sessionId = op.uuid('sessionId', 'Session ID');
	const turnId = op.optionalUuid('turnId', 'Turn ID') ?? currentTurnId(op, (await readSession(op, sessionId)).session);
	return await waitUntilDone(op, turnPoll(op, sessionId, turnId));
}

/** Answers or rejects the question that paused the conversation, without having to look up its IDs. */
async function resolveQuestion(op: OperationContext, action: 'answers' | 'reject', body: IDataObject): Promise<IDataObject> {
	const sessionId = op.uuid('sessionId', 'Session ID');
	const { session, etag } = await readSession(op, sessionId);
	for (const turn of session.turns) {
		const question = turn.status === 'waiting_for_user' ? turn.messages.find(isPendingQuestion) : undefined;
		if (!question) continue;
		const response = await op.call<Session>({
			method: 'POST',
			path: `${turnPath(sessionId, turn.id)}/questions/${encodeURIComponent(question.message_id)}/${action}`,
			body,
			headers: { 'Idempotency-Key': randomUUID(), 'If-Match': etag },
		});
		return await finish(op, response.body, turn.id);
	}
	throw op.error(`Chat session ${sessionId} has no pending question`);
}

export async function answerQuestion(op: OperationContext): Promise<IDataObject> {
	const answers = op.jsonArray<string[]>('answersJson', 'Answers');
	const valid = answers.every((entry) => Array.isArray(entry) && entry.every((value) => typeof value === 'string'));
	if (!answers.length || !valid) {
		throw op.error('Answers must be an array with one array of strings per prompt, e.g. [["Yes"]]');
	}
	return await resolveQuestion(op, 'answers', { answers });
}

export async function rejectQuestion(op: OperationContext): Promise<IDataObject> {
	return await resolveQuestion(op, 'reject', {});
}

export async function cancelTurn(op: OperationContext): Promise<IDataObject> {
	const sessionId = op.uuid('sessionId', 'Session ID');
	const { session, etag } = await readSession(op, sessionId);
	const turnId = op.optionalUuid('turnId', 'Turn ID') ?? currentTurnId(op, session);
	const response = await op.call({
		method: 'DELETE',
		path: turnPath(sessionId, turnId),
		headers: { 'If-Match': etag },
	});
	return response.body;
}
