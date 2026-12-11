import { createReadToolDefinition, defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
	const read = createReadToolDefinition(process.cwd(), {});
	pi.registerTool(
		defineTool({
			name: "img",
			label: "img",
			description: "",
			parameters: Type.Object({ path: Type.String() }),
			async execute(toolCallId, { path }, signal, onUpdate, ctx) {
				const result = await read.execute(toolCallId, { path }, signal, onUpdate, ctx);
				if (result.content.some((block) => block.type === "image")) return result;
				const note = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n").trim();
				return {
					content: [{ type: "text" as const, text: note || `img: ${path} is not an image` }],
					details: result.details,
					isError: true,
				};
			},
		}),
	);
}
