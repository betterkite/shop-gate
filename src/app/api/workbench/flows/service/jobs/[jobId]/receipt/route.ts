import { handleFlowService } from '@/lib/workbench/flows/service-http';

export const POST = (request: Request) => handleFlowService(request, 'receipt');
