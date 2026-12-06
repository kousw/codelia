export type InstallLayout = "npm" | "standalone" | "workspace";

export type SelfInvocation = {
	executable: string;
	argsPrefix: readonly string[];
};
