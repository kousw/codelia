const normalizePackagePath = (value) =>
	value.replaceAll("\\", "/").replace(/^\.\//, "");

const collectTypesFromExports = (node, out) => {
	if (!node || typeof node !== "object") return;
	if (Array.isArray(node)) {
		for (const item of node) collectTypesFromExports(item, out);
		return;
	}
	for (const [key, value] of Object.entries(node)) {
		if (key === "types" && typeof value === "string" && value.trim()) {
			out.add(normalizePackagePath(value.trim()));
			continue;
		}
		if (value && typeof value === "object") {
			collectTypesFromExports(value, out);
		}
	}
};

export const collectDeclaredTypeFiles = (packageJson) => {
	const files = new Set();
	for (const field of ["types", "typings"]) {
		const value = packageJson?.[field];
		if (typeof value === "string" && value.trim()) {
			files.add(normalizePackagePath(value.trim()));
		}
	}
	collectTypesFromExports(packageJson?.exports, files);
	return [...files].sort();
};

export const assertPackedTypesPresent = (
	packageLabel,
	packageJson,
	packedFiles,
) => {
	const declared = collectDeclaredTypeFiles(packageJson);
	if (declared.length === 0) return;
	const packedSet = new Set(
		packedFiles
			.map((entry) => (typeof entry === "string" ? entry : entry?.path))
			.filter((value) => typeof value === "string")
			.map((value) => normalizePackagePath(value)),
	);
	const missing = declared.filter((file) => !packedSet.has(file));
	if (missing.length > 0) {
		throw new Error(
			`${packageLabel} is missing declared type definition file(s) in npm pack output: ${missing.join(", ")}`,
		);
	}
};
