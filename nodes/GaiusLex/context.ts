import {
	NodeOperationError,
	type IBinaryData,
	type IDataObject,
	type IExecuteFunctions,
	type IRequestOptions,
} from 'n8n-workflow';
import type { Buffer } from 'buffer';

const MEGABYTE = 1024 * 1024;

export const MAX_TEXT_LENGTH = 200_000;
export const MAX_JSON_INPUT_LENGTH = 100_000;
export const MAX_FILE_BYTES = 25 * MEGABYTE;
export const MAX_RECORDING_BYTES = 200 * MEGABYTE;

const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 600_000;
const MAX_ERROR_DETAIL_LENGTH = 500;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ApiResponse<T = IDataObject> = {
	statusCode: number;
	headers: Record<string, string | undefined>;
	body: T;
};

type UploadPart = { value: Buffer; options: { filename: string; contentType?: string } };
type FormFields = Record<string, string | UploadPart | UploadPart[]>;

type ApiRequest = {
	method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	path: string;
	qs?: IDataObject;
	body?: IDataObject;
	formData?: FormFields;
	headers?: Record<string, string>;
	/** Return the body as a Buffer instead of parsing it as JSON. */
	binary?: boolean;
};

/** Parameters, validation and HTTP access for a single input item. */
export class OperationContext {
	constructor(
		readonly ctx: IExecuteFunctions,
		readonly itemIndex: number,
		private readonly baseUrl: string,
		private readonly apiKey: string,
	) {}

	error(message: string, description?: string): NodeOperationError {
		return new NodeOperationError(this.ctx.getNode(), message, { itemIndex: this.itemIndex, description });
	}

	// --- Parameters ---------------------------------------------------------

	param<T>(name: string): T {
		return this.ctx.getNodeParameter(name, this.itemIndex) as T;
	}

	bool(name: string): boolean {
		return this.param<boolean>(name);
	}

	/** Expressions can resolve to numbers or null, so every value is converted to a string. */
	text(name: string, label: string, maxLength = MAX_TEXT_LENGTH): string {
		const value = String(this.param<unknown>(name) ?? '');
		if (value.length > maxLength) {
			throw this.error(`${label} exceeds the maximum length of ${maxLength} characters`);
		}
		return value;
	}

	required(name: string, label: string, maxLength = MAX_TEXT_LENGTH): string {
		const value = this.text(name, label, maxLength).trim();
		if (!value) throw this.error(`${label} is required`);
		return value;
	}

	number(name: string, label: string, min: number, max: number): number {
		const value = Number(this.param<unknown>(name));
		if (!Number.isFinite(value) || value < min || value > max) {
			throw this.error(`${label} must be between ${min} and ${max}`);
		}
		return value;
	}

	integer(name: string, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
		const value = Number(this.param<unknown>(name));
		if (!Number.isInteger(value) || value < min || value > max) {
			throw this.error(
				max === Number.MAX_SAFE_INTEGER
					? `${label} must be an integer of at least ${min}`
					: `${label} must be an integer between ${min} and ${max}`,
			);
		}
		return value;
	}

	uuid(name: string, label: string): string {
		const value = this.required(name, label);
		if (!UUID_PATTERN.test(value)) throw this.error(`${label} must be a valid UUID`);
		return value;
	}

	optionalUuid(name: string, label: string): string | undefined {
		return this.text(name, label).trim() ? this.uuid(name, label) : undefined;
	}

	list(name: string, label: string): string[] {
		return this.text(name, label)
			.split(',')
			.map((entry) => entry.trim())
			.filter(Boolean);
	}

	httpUrl(name: string, label: string): string {
		return normalizeHttpUrl(this.required(name, label), label, (message) => this.error(message));
	}

	jsonArray<T = IDataObject>(name: string, label: string): T[] {
		const value = this.json(name, label, '[]');
		if (!Array.isArray(value)) throw this.error(`${label} must be a JSON array`);
		return value as T[];
	}

	jsonObject(name: string, label: string): IDataObject {
		const value = this.json(name, label, '{}');
		if (value === null || typeof value !== 'object' || Array.isArray(value)) {
			throw this.error(`${label} must be a JSON object`);
		}
		return value as IDataObject;
	}

	private json(name: string, label: string, fallback: string): unknown {
		const raw = this.param<unknown>(name);
		// An expression may already resolve to an object or an array.
		if (raw !== null && typeof raw === 'object') return raw;
		const text = this.text(name, label, MAX_JSON_INPUT_LENGTH);
		try {
			return JSON.parse(text.trim() || fallback);
		} catch {
			throw this.error(`Invalid JSON in ${label}`);
		}
	}

	/** Reads through the n8n helper, which also handles binary data stored on disk or in S3. */
	async file(binaryField: string, maxBytes = MAX_FILE_BYTES): Promise<UploadPart> {
		const binary: IBinaryData | undefined = this.ctx.getInputData()[this.itemIndex]?.binary?.[binaryField];
		if (!binary) throw this.error(`No binary data found in field "${binaryField}"`);

		const value = await this.ctx.helpers.getBinaryDataBuffer(this.itemIndex, binaryField);
		if (value.length === 0) throw this.error(`Binary field "${binaryField}" is empty`);
		if (value.length > maxBytes) {
			throw this.error(`Binary field "${binaryField}" exceeds the ${maxBytes / MEGABYTE} MB limit`);
		}
		return {
			value,
			options: {
				filename: binary.fileName || 'file',
				...(binary.mimeType ? { contentType: binary.mimeType } : {}),
			},
		};
	}

	// --- HTTP ---------------------------------------------------------------

	/** Sends a request and returns the response whatever its HTTP status is. */
	async send<T = IDataObject>(request: ApiRequest): Promise<ApiResponse<T>> {
		const options: IRequestOptions = {
			method: request.method,
			uri: `${this.baseUrl}${request.path}`,
			headers: { Authorization: `Api-Key ${this.apiKey}`, ...request.headers },
			followRedirect: false,
			timeout: request.formData ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
			resolveWithFullResponse: true,
			simple: false,
		};
		if (request.binary) {
			options.encoding = null;
			options.timeout = UPLOAD_TIMEOUT_MS;
		} else {
			options.json = true;
		}
		if (request.qs) {
			options.qs = request.qs;
			options.useQuerystring = true; // arrays as repeated parameters: a=1&a=2
		}
		if (request.body) options.body = request.body;
		if (request.formData) options.formData = request.formData;

		try {
			return (await this.ctx.helpers.request(options)) as ApiResponse<T>;
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Unknown request error';
			throw this.error(
				`Request to Gaius-Lex failed for ${request.method} ${request.path}: ${message}`,
				'Request details are intentionally redacted to avoid leaking secrets or payload data.',
			);
		}
	}

	/** Sends a request and throws unless the API answers with a 2xx status. */
	async call<T = IDataObject>(request: ApiRequest): Promise<ApiResponse<T>> {
		const response = await this.send<T>(request);
		if (response.statusCode < 200 || response.statusCode >= 300) {
			throw this.httpError(`${request.method} ${request.path}`, response);
		}
		return response;
	}

	httpError(requestLabel: string, response: ApiResponse<unknown>): NodeOperationError {
		const retryAfter = response.headers?.['retry-after'];
		return this.error(
			`Gaius-Lex answered ${response.statusCode} for ${requestLabel}${describeErrorBody(response.body)}`,
			retryAfter ? `Retry after: ${retryAfter}` : undefined,
		);
	}

	async get(path: string, qs?: IDataObject): Promise<IDataObject> {
		return (await this.call({ method: 'GET', path, qs })).body;
	}

	async post(path: string, body: IDataObject): Promise<IDataObject> {
		return (await this.call({ method: 'POST', path, body })).body;
	}

	async upload(path: string, formData: FormFields): Promise<IDataObject> {
		return (await this.call({ method: 'POST', path, formData })).body;
	}
}

export function normalizeHttpUrl(value: string, label: string, createError: (message: string) => Error): string {
	let parsed: URL;
	try {
		parsed = new URL(value.trim());
	} catch {
		throw createError(`${label} must be a valid absolute URL`);
	}
	if (!['http:', 'https:'].includes(parsed.protocol)) throw createError(`${label} must use http or https`);
	return parsed.toString().replace(/\/$/, '');
}

/** Only the documented error fields are shown, never the whole body. */
function describeErrorBody(body: unknown): string {
	let parsed = body;
	if (body instanceof Uint8Array || typeof body === 'string') {
		try {
			parsed = JSON.parse(body.toString());
		} catch {
			return '';
		}
	}
	if (parsed === null || typeof parsed !== 'object') return '';
	const fields = parsed as IDataObject;
	const code = fields.code ?? fields.error_code ?? fields.reason_code;
	const detail = fields.detail ?? fields.reason ?? fields.message ?? fields.error;
	const parts = [code, fields.field, detail].filter((part) => typeof part === 'string' && part !== '');
	return parts.length ? `: ${parts.join(' - ').slice(0, MAX_ERROR_DETAIL_LENGTH)}` : '';
}
