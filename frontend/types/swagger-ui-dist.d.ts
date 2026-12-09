declare module "swagger-ui-dist" {
  export interface SwaggerUiInstance {
    destroy?: () => void;
  }

  export type SwaggerUiFactory = ((
    options: Record<string, unknown>,
  ) => SwaggerUiInstance) & {
    presets: { apis: unknown };
  };

  export const SwaggerUIBundle: SwaggerUiFactory;
  export const SwaggerUIStandalonePreset: unknown;
  const defaultExport: SwaggerUiFactory;
  export default defaultExport;
}

declare module "swagger-ui-dist/swagger-ui.css";
