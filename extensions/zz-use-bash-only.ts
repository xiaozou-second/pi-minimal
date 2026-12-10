import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROMPT = "use bash to do everything.";

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", (event) => {
		const { appendSystemPrompt, contextFiles, skills, cwd } = event.systemPromptOptions;
		const parts = [PROMPT];

		if (appendSystemPrompt.trim()) {
			parts.push(`<addendum>\n${appendSystemPrompt}\n</addendum>`);
		}

		if (contextFiles.length > 0) {
			parts.push(
				contextFiles
					.map(({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`)
					.join("\n\n"),
			);
		}

		const listed = skills.filter((skill) => !skill.disableModelInvocation);
		if (listed.length > 0) {
			const rows = listed.map((skill) => `${skill.name}: ${skill.description} (${skill.filePath})`).join("\n");
			parts.push(`<skills>\nRead a matching skill file with bash.\n${rows}\n</skills>`);
		}

		parts.push(`<cwd>\n${cwd.replace(/\\/g, "/")}\n</cwd>`);

		return { systemPrompt: parts.join("\n\n") };
	});
}
