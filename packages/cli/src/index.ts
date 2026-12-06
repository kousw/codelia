const failStartup = (message: string): void => {
	console.error(message);
	process.exitCode = 1;
};

const main = async (): Promise<void> => {
	if (process.argv[2] === "__internal") {
		if (process.argv[3] !== "subagent-child") {
			failStartup("Unknown internal Codelia command.");
			return;
		}
		try {
			const { runSubagentChild } = await import("@codelia/runtime/sdk");
			await runSubagentChild();
		} catch {
			// Bootstrap errors can include private manifest data or credentials.
			failStartup("Could not start the Codelia subagent child.");
		}
		return;
	}

	await import("./main")
		.then(({ runCli, reportCliError }) =>
			runCli(process.argv.slice(2)).catch(reportCliError),
		)
		.catch(() => failStartup("Could not start Codelia."));
};

void main();
