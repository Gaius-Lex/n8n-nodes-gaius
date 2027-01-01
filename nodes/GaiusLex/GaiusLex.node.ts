import {
	NodeOperationError,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';
import { OperationContext, normalizeHttpUrl } from './context';
import { operations } from './operations';
import { properties } from './properties';

const DEFAULT_BASE_URL = 'https://api.gaius-lex.pl';

export class GaiusLex implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Gaius-Lex',
		name: 'gaiusLex',
		icon: 'file:gaiuslex.svg',
		group: ['transform'],
		// 1.1: "Wait for Completion" is on by default for asynchronous operations.
		version: [1, 1.1],
		defaultVersion: 1.1,
		description: 'Interact with the Gaius-Lex API',
		defaults: {
			name: 'Gaius-Lex',
			color: '#2E5B8A',
		},
		inputs: ['main'],
		outputs: ['main'],
		credentials: [
			{
				name: 'gaiusLexApi',
				required: true,
			},
		],
		properties,
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const credentials = await this.getCredentials('gaiusLexApi');
				const baseUrl = normalizeHttpUrl(
					(credentials.baseUrl as string) || DEFAULT_BASE_URL,
					'Base URL',
					(message) => new NodeOperationError(this.getNode(), message, { itemIndex: i }),
				);
				const name = this.getNodeParameter('operation', i) as string;
				const operation = operations[name];
				if (!operation) throw new NodeOperationError(this.getNode(), `Unknown operation: ${name}`, { itemIndex: i });

				const result = await operation(new OperationContext(this, i, baseUrl, credentials.apiKey as string));
				returnData.push({ ...result, pairedItem: { item: i } } as INodeExecutionData);
			} catch (error) {
				if (!this.continueOnFail() || this.getExecutionCancelSignal()?.aborted) throw error;
				returnData.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
			}
		}

		return [returnData];
	}
}
