import { readdir as fs_readdir } from "fs/promises";
import { Utils } from "../utils";
import path from "path";

export class PublishingService {

    protected readonly architectures: ["amd64", "arm64"] | ["amd64"] | ["arm64"];

    constructor(
        protected readonly version: string | "auto" = "auto",
        architecture: "amd64" | "arm64" | "all" = "all",
        protected readonly basePath = "."
    ) {
        if (architecture === "all") {
            this.architectures = ["amd64", "arm64"];
        } else {
            this.architectures = [architecture];
        }
    }

    /** @param requireImage Fail if the build left no ISO. */
    async run(requireImage = false) {

        for (const arch of this.architectures) {

            const buildFiles = await fs_readdir(path.join(this.basePath, "tmp", "build"));

            // Checked on the built files: checkFiles() leaves out the ones that are already uploaded.
            if (requireImage && !buildFiles.some((file) => file.endsWith(`-${arch}.hybrid.iso`))) {
                throw new Error(`The build produced no image for architecture ${arch}.`);
            }

            const files = await this.checkFiles(buildFiles, arch);

            if (Object.keys(files).length === 0) {
                console.log("No new files to upload for architecture:", arch);
                continue;
            }

            for (const [version, versionFiles] of Object.entries(files)) {
                console.log(`Uploading files for version ${version}...`);
                await this.uploadFiles(version, versionFiles);
            }
        }
    }

    private async checkFiles(files: string[], architecture: "amd64" | "arm64") {

        const versions: Record<string, string[]> = {};

        const regex = new RegExp(`^leios-live-([0-9]+\\.[0-9]+\\.[0-9]+-\\d{8})-${architecture}\\..*$`);

        for (const file of files) {
            const match = file.match(regex);
            if (match) {
                const version = match[1];
                if (typeof version !== "string") {
                    continue;
                }

                if (this.version !== "auto" && version !== this.version) {
                    console.warn(`Skipping file ${file} as its version ${version} does not match the specified version ${this.version}.`);
                    continue;
                }

                if (!versions[version]) {
                    versions[version] = [];
                }
                versions[version].push(file);
            }
        }


        const existingFiles = await this.getExistingUploadedFiles(Object.keys(versions));
        
        const results: Record<string, string[]> = {};

        for (const [version, versionFiles] of Object.entries(versions)) {

            const requiredFiles = [
                `leios-live-${version}-${architecture}.hybrid.iso`,
                `leios-live-${version}-${architecture}.files`,
                `leios-live-${version}-${architecture}.packages`,
                `leios-live-${version}-${architecture}.contents`,
            ];

            if (!requiredFiles.every(f => versionFiles.includes(f))) {
                throw new Error(`Some files of version ${version} (${architecture}) are missing to create a proper release.`);
            }
            if (versionFiles.length !== requiredFiles.length) {
                continue;
            }

            // results[version] = versionFiles.filter(f => !existingFiles.includes(f));

            const toUpload = [];
            for (const file of versionFiles) {
                if (!existingFiles[version]?.includes(file)) {
                    toUpload.push(file);
                } else {
                    console.log(`File ${file} for version ${version} already exists, skipping upload.`);
                }
            }
            if (toUpload.length === 0) {
                continue;
            }
            results[version] = toUpload;

        }
        return results;
    }

    private async uploadFiles(version: string, files: string[]) {

        for (const file of files) {
            await this.uploadFile(version, file);
        }

    }

    private async uploadFile(version: string, file: string) {

        const GIT_DEPLOY_KEY_ID = Utils.requireEnvVariable("GIT_DEPLOY_KEY_ID");
        const GIT_DEPLOY_KEY_SECRET = Utils.requireEnvVariable("GIT_DEPLOY_KEY_SECRET");

        // --fail-with-body: an HTTP error (e.g. a rejected deploy token) fails the upload.
        const result = await Bun.spawn([
            "curl",
            "--fail-with-body",
            "--location",
            "--user",
            `${GIT_DEPLOY_KEY_ID}:${GIT_DEPLOY_KEY_SECRET}`,
            "--upload-file", path.join(this.basePath, "tmp", "build", file),
            `https://git.leicraftmc.de/api/v4/projects/5/packages/generic/release-${version}/${version}/${file}`,
        ]).exited;

        // A failed upload fails the publish, so CI doesn't report (and announce) an incomplete release.
        if (result !== 0) {
            throw new Error(`Failed to upload file ${file} for version ${version} (curl exit code ${result}).`);
        }
        console.log(`Uploaded file ${file} for version ${version}.`);
    }

    private async getExistingUploadedFiles(requestedVersions: string[]): Promise<Record<string, string[]>> {

        const response = await fetch("https://git.leicraftmc.de/api/v4/projects/5/packages");
        if (!response.ok) {
            throw new Error(`Failed to fetch packages: ${response.status} ${response.statusText}`);
        }
        const verionsData = await response.json() as Array<{
            id: number,
            name: string,
            version: string,
            package_type: string,
            status: string,
            _links: Record<string, string>,
            created_at: string,
            last_downloaded_at: string,
            tags: []
        }>;

        const result: Record<string, string[]> = {};

        for (const pkg of verionsData) {
            if (!requestedVersions.includes(pkg.version) || pkg.package_type !== "generic" || pkg.name.startsWith("release-") === false) {
                continue;
            }
            const response = await fetch(`https://git.leicraftmc.de/api/v4/projects/5/packages/${pkg.id}/package_files`);
            if (!response.ok) {
                throw new Error(`Failed to fetch existing files: ${response.status} ${response.statusText}`);
            }

            const data = await response.json() as Array<{
                id: number,
                package_id: number,
                created_at: string,
                file_name: string,
                size: number,
                file_md5: string | null,
                file_sha1: string | null,
                file_sha256: string | null
            }>;

            result[pkg.version] = data.map(file => file.file_name);
        }

        return result;
    }

}
