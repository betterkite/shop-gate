import { handleFlowService } from '@/lib/workbench/flows/service-http';

export const GET = (request: Request) => handleFlowService(request, 'read');
