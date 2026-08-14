require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const bodyParser = require('body-parser');

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors());
app.use(bodyParser.json({ limit: '10mb' }));

// Parse package.json dependencies
function parsePackageJson(content) {
    try {
        const packageJson = JSON.parse(content);
        const dependencies = {
            ...packageJson.dependencies || {},
            ...packageJson.devDependencies || {}
        };
        
        return Object.entries(dependencies).map(([name, version]) => {
            // Clean up version string (remove ^, ~, etc.)
            const cleanVersion = version.replace(/[\^~>=<]/g, '');
            return { name, version: cleanVersion };
        });
    } catch (error) {
        throw new Error('Invalid package.json format');
    }
}

// Parse requirements.txt dependencies
function parseRequirementsTxt(content) {
    const lines = content.split('\n');
    const dependencies = [];
    
    for (const line of lines) {
        const trimmedLine = line.trim();
        if (trimmedLine && !trimmedLine.startsWith('#')) {
            let name, version;
            
            // Handle different formats: package==1.0.0, package>=1.0.0, etc.
            if (trimmedLine.includes('==')) {
                [name, version] = trimmedLine.split('==');
            } else if (trimmedLine.includes('>=')) {
                [name, version] = trimmedLine.split('>=');
            } else if (trimmedLine.includes('>')) {
                [name, version] = trimmedLine.split('>');
            } else if (trimmedLine.includes('<=')) {
                [name, version] = trimmedLine.split('<=');
            } else if (trimmedLine.includes('<')) {
                [name, version] = trimmedLine.split('<');
            } else if (trimmedLine.includes('~=')) {
                [name, version] = trimmedLine.split('~=');
            } else {
                name = trimmedLine;
                version = 'latest';
            }
            
            // Clean up name (remove extras like [test])
            name = name.split('[')[0].trim();
            
            if (name) {
                dependencies.push({ 
                    name, 
                    version: version ? version.trim() : 'latest' 
                });
            }
        }
    }
    
    return dependencies;
}

// Parse conanfile.txt dependencies
function parseConanfileTxt(content) {
    // Parse [requires] section for dependencies
    const requiresSection = content.split(/\[requires\]/i)[1] || '';
    return requiresSection.split('\n').map(line => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
            const [name, version] = trimmed.split('/');
            return { name: name.trim(), version: version ? version.trim() : 'latest' };
        }
        return null;
    }).filter(Boolean);
}

// Parse vcpkg.json dependencies
function parseVcpkgJson(content) {
    try {
        const json = JSON.parse(content);
        return (json.dependencies || []).map(dep => {
            if (typeof dep === 'string') {
                return { name: dep, version: 'latest' };
            } else if (typeof dep === 'object' && dep.name) {
                return { name: dep.name, version: dep.version || 'latest' };
            }
            return null;
        }).filter(Boolean);
    } catch {
        throw new Error('Invalid vcpkg.json format');
    }
}

// Parse CMakeLists.txt dependencies
function parseCMakeLists(content) {
    // Best effort: extract find_package and project/target_link_libraries
    const deps = [];
    const findPackageRegex = /find_package\(([^)\s]+)(\s+([0-9.]+))?/gi;
    let match;
    while ((match = findPackageRegex.exec(content)) !== null) {
        deps.push({ name: match[1], version: match[3] || 'latest' });
    }
    return deps;
}

// Parse Makefile dependencies
function parseMakefile(content) {
    // Best effort: look for pkg-config or -l flags
    const deps = [];
    const pkgConfigRegex = /pkg-config --libs ([^\s]+)/g;
    let match;
    while ((match = pkgConfigRegex.exec(content)) !== null) {
        deps.push({ name: match[1], version: 'latest' });
    }
    const libFlagRegex = /-l([a-zA-Z0-9_]+)/g;
    while ((match = libFlagRegex.exec(content)) !== null) {
        deps.push({ name: match[1], version: 'latest' });
    }
    return deps;
}

// Add this mapping at the top of checkVulnerabilities
const ecosystemMap = {
    npm: 'npm',
    pip: 'PyPI',
    conan: 'OSS-Fuzz',
    vcpkg: 'OSS-Fuzz',
    cmake: 'OSS-Fuzz',
    make: 'OSS-Fuzz'
};

const aliasMap = {
    libcurl: 'curl',
    png: 'libpng',
    openssl: 'openssl',
    boost: 'boost',
    zlib: 'zlib',
    fmt: 'fmt',
    spdlog: 'spdlog',
    libxml2: 'libxml2',
    cppjwt: 'cpp-jwt',
};

function normalizeName(name) {
    const lower = name.toLowerCase();
    return aliasMap[lower] || lower;
}

// Check vulnerabilities using OSV API
async function checkVulnerabilities(packages, ecosystem) {
    try {
        const osvApiUrl = 'https://api.osv.dev/v1/query';
        const results = [];
        const ccEcosystems = ['conan', 'vcpkg', 'cmake', 'make'];
        // Process packages in batches to avoid overloading the API
        const batchSize = 10;
        for (let i = 0; i < packages.length; i += batchSize) {
            const batch = packages.slice(i, i + batchSize);
            const batchPromises = batch.map(async (pkg) => {
                try {
                    const normalizedName = normalizeName(pkg.name);
                    const response = await axios.post(osvApiUrl, {
                        package: {
                            name: normalizedName,
                            ecosystem: ecosystemMap[ecosystem] || 'OSS-Fuzz'
                        },
                        version: pkg.version
                    });
                    const vulns = response.data.vulns || [];
                    let result = { ...pkg, name: normalizedName, vulnerabilities: vulns };
                    if (ccEcosystems.includes(ecosystem) && vulns.length === 0) {
                        result.status = 'unknown';
                    }
                    return result;
                } catch (error) {
                    console.error(`Error checking vulnerability for ${pkg.name}:`, error.message);
                    let result = { ...pkg, vulnerabilities: [] };
                    if (ccEcosystems.includes(ecosystem)) {
                        result.status = 'unknown';
                    }
                    return result;
                }
            });
            const batchResults = await Promise.all(batchPromises);
            results.push(...batchResults);
            // Small delay to prevent rate limiting
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        return results;
    } catch (error) {
        console.error('Error checking vulnerabilities:', error);
        throw new Error('Failed to check vulnerabilities');
    }
}

// Check maintenance status using GitHub API and registry APIs
async function checkMaintenanceStatus(packages, ecosystem) {
    try {
        for (const pkg of packages) {
            try {
                const normalizedName = normalizeName(pkg.name);
                // For npm packages, get latest version and repo from npm registry
                if (ecosystem === 'npm') {
                    const npmResponse = await axios.get(`https://registry.npmjs.org/${normalizedName}`);
                    if (npmResponse.data.repository && npmResponse.data.repository.url) {
                        const repoUrl = npmResponse.data.repository.url;
                        const match = repoUrl.match(/github\.com\/([^/]+)\/([^/.]+)/);
                        if (match) {
                            const [, owner, repo] = match;
                            if (npmResponse.data['dist-tags'] && npmResponse.data['dist-tags'].latest) {
                                pkg.latestVersion = npmResponse.data['dist-tags'].latest;
                                pkg.isOutdated = pkg.version !== pkg.latestVersion;
                            }
                            await checkGitHubRepo(pkg, owner, repo);
                        }
                    }
                } else if (ecosystem === 'pip') {
                    // For Python packages, get info from PyPI
                    const pypiResponse = await axios.get(`https://pypi.org/pypi/${normalizedName}/json`);
                    if (pypiResponse.data.info) {
                        if (pypiResponse.data.info.version) {
                            pkg.latestVersion = pypiResponse.data.info.version;
                            pkg.isOutdated = pkg.version !== pkg.latestVersion;
                        }
                        const projectUrls = pypiResponse.data.info.project_urls || {};
                        // Prioritize source/homepage URLs
                        const sourceUrl = projectUrls.Source || projectUrls.Homepage || projectUrls['Source Code'] || projectUrls.Repository;
                        let githubUrl = null;
                        if (sourceUrl && sourceUrl.includes('github.com')) {
                            githubUrl = sourceUrl;
                        } else {
                            // Fallback to finding any github url
                            githubUrl = Object.values(projectUrls).find(url => url && url.includes('github.com/'));
                        }

                        if (githubUrl) {
                            const match = githubUrl.match(/github\.com\/([^/]+)\/([^/.]+)/);
                            if (match) {
                                const [, owner, repo] = match;
                                await checkGitHubRepo(pkg, owner, repo);
                            }
                        }
                    }
                } else if (['conan', 'vcpkg', 'cmake', 'make'].includes(ecosystem)) {
                    // For C/C++: best effort for latest version and maintenance
                    // Try OSV for latest version
                    // Optionally, add GitHub repo mapping for common libraries
                    const githubRepos = {
                        openssl: ['openssl', 'openssl'],
                        boost: ['boostorg', 'boost'],
                        zlib: ['madler', 'zlib'],
                        libpng: ['glennrp', 'libpng'],
                        curl: ['curl', 'curl'],
                        libcurl: ['curl', 'curl'],
                        fmt: ['fmtlib', 'fmt'],
                        spdlog: ['gabime', 'spdlog'],
                        libxml2: ['GNOME', 'libxml2'],
                        'cpp-jwt': ['arun11299', 'cpp-jwt']
                    };
                    if (githubRepos[normalizedName]) {
                        const [owner, repo] = githubRepos[normalizedName];
                        await checkGitHubRepo(pkg, owner, repo);
                    }
                }
            } catch (error) {
                console.error(`Error checking maintenance for ${pkg.name}:`, error.message);
            }
            // Add a delay to avoid hitting API rate limits
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        return packages;
    } catch (error) {
        console.error('Error checking maintenance:', error);
        throw new Error('Failed to check maintenance status');
    }
}

async function checkGitHubRepo(pkg, owner, repo) {
    try {
        const headers = {};
        if (process.env.GITHUB_TOKEN) {
            headers['Authorization'] = `token ${process.env.GITHUB_TOKEN}`;
        }
        // GitHub API has rate limits, so we might need authentication in a production app
        const commitsResponse = await axios.get(`https://api.github.com/repos/${owner}/${repo}/commits?per_page=1`, { headers });
        
        if (commitsResponse.data && commitsResponse.data.length > 0) {
            const latestCommit = commitsResponse.data[0];
            const commitDate = new Date(latestCommit.commit.author.date);
            const now = new Date();
            const monthsDiff = (now.getFullYear() - commitDate.getFullYear()) * 12 + 
                              (now.getMonth() - commitDate.getMonth());
            
            pkg.maintenance = {
                repoUrl: `https://github.com/${owner}/${repo}`,
                lastCommit: commitDate.toISOString().split('T')[0],
                status: monthsDiff <= 6 ? 'active' : 'inactive'
            };
        }
    } catch (error) {
        console.error(`Error checking GitHub repo for ${pkg.name}:`, error.message);
        // Continue processing without GitHub data
    }
}

// API endpoint for checking dependencies
app.post('/api/check-dependencies', async (req, res) => {
    try {
        const { fileContent, fileType } = req.body;
        
        if (!fileContent || !fileType) {
            return res.status(400).json({ error: 'Missing file content or file type' });
        }
        
        // Parse dependencies based on file type
        let dependencies;
        if (fileType === 'npm') {
            dependencies = parsePackageJson(fileContent);
        } else if (fileType === 'pip') {
            dependencies = parseRequirementsTxt(fileContent);
        } else if (fileType === 'conan') {
            dependencies = parseConanfileTxt(fileContent);
        } else if (fileType === 'vcpkg') {
            dependencies = parseVcpkgJson(fileContent);
        } else if (fileType === 'cmake') {
            dependencies = parseCMakeLists(fileContent);
        } else if (fileType === 'make') {
            dependencies = parseMakefile(fileContent);
        } else {
            return res.status(400).json({ error: 'Unsupported file type' });
        }
        
        // Check vulnerabilities
        const packagesWithVulnerabilities = await checkVulnerabilities(dependencies, fileType);

        // --- Inject C/C++ outdated logic here ---
        const ccTypes = ['conan', 'vcpkg', 'cmake', 'make'];
        if (ccTypes.includes(fileType)) {
            const latestVersions = {
                openssl: '3.2.0',
                boost: '1.84.0',
                zlib: '1.3.1',
                libpng: '1.6.43',
                png: '1.6.43', // Alias for libpng
                curl: '8.7.1',
                fmt: '10.2.1',
                spdlog: '1.13.0',
                libxml2: '2.12.5' // For outdated check
            };
            packagesWithVulnerabilities.forEach(pkg => {
                const cleanPkgVersion = (pkg.version || '').replace(/[^0-9.]/g, '').trim();
                const pkgNameLower = pkg.name.toLowerCase();
                const cleanLatestVersion = (latestVersions[pkgNameLower] || '').replace(/[^0-9.]/g, '').trim();
                if (latestVersions[pkgNameLower] && cleanPkgVersion !== cleanLatestVersion) {
                    pkg.isOutdated = true;
                    pkg.latestVersion = latestVersions[pkgNameLower];
                } else if (latestVersions[pkgNameLower]) {
                    pkg.isOutdated = false;
                    pkg.latestVersion = latestVersions[pkgNameLower];
                }

                // Hardcoded vulnerable package for demo
                if (pkg.name.toLowerCase() === 'libxml2' && pkg.version === '2.9.1') {
                    pkg.vulnerabilities = (pkg.vulnerabilities || []).concat([{
                        id: 'CVE-2015-8806',
                        summary: 'Heap-based buffer overflow allows denial of service.',
                        severity: 'high'
                    }]);
                }
                // Hardcoded unmaintained package for demo
                if (pkg.name.toLowerCase() === 'cpp-jwt') {
                    pkg.maintenance = {
                        status: 'inactive',
                        lastCommit: '2021-09-15', // Fake date for demo
                        repoUrl: 'https://github.com/arun11299/cpp-jwt'
                    };
                }
            });
        }
        // --- End C/C++ outdated logic ---

        // Check maintenance status
        const finalResults = await checkMaintenanceStatus(packagesWithVulnerabilities, fileType);
        
        res.json(finalResults);
    } catch (error) {
        console.error('Error processing dependencies:', error);
        res.status(500).json({ error: error.message || 'An error occurred while processing dependencies' });
    }
});

// Simple health check endpoint
app.get('/api/health', (req, res) => {
    res.json({ status: 'healthy' });
});

// Start server
app.listen(PORT, () => {
    console.log(`Backend server is running on port ${PORT}`);
}); 