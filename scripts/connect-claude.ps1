<#
.SYNOPSIS
Connects Claude Code to the Jellyfin MCP server of your stack.

.DESCRIPTION
Checks that the MCP endpoint answers and accepts the token, then saves both as user
environment variables (JELLYFIN_MCP_URL and JELLYFIN_MCP_TOKEN). The .mcp.json in this
repository reads them, so Claude Code started in this folder gets the "jellyfin" server.
The token is read without echoing it, so it stays out of the shell history.

.PARAMETER Url
Where the stack runs: a host name ("nas.local", port 8097 is assumed), a base URL
("http://nas.local:8097") or the full endpoint ("https://mcp.example.com/mcp").

.EXAMPLE
.\scripts\connect-claude.ps1 -Url nas.local
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string] $Url
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

function Resolve-McpEndpoint([string] $Value) {
    $text = $Value.Trim()
    if ($text -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://') {
        # A bare host name or address: the stack publishes the MCP server on port 8097.
        if ($text -notmatch '^(\[[^\]]+\]|[^/:]+):\d+') {
            $text = $text -replace '^(\[[^\]]+\]|[^/]+?)(?=/|$)', '$1:8097'
        }
        $text = "http://$text"
    }
    $uri = [Uri]$text
    $path = $uri.AbsolutePath.TrimEnd('/')
    if (-not $path.EndsWith('/mcp')) { $path = "$path/mcp" }
    # Scheme, host and port as given (no query or fragment), then the path ending in /mcp.
    return $uri.GetLeftPart([UriPartial]::Authority) + $path
}

$endpoint = Resolve-McpEndpoint $Url

$saved = [Environment]::GetEnvironmentVariable('JELLYFIN_MCP_TOKEN', 'User')
$prompt = 'MCP_AUTH_TOKEN of the stack'
if ($saved) { $prompt += ' (Enter keeps the saved one)' }
$secure = Read-Host -Prompt $prompt -AsSecureString
$token = (New-Object System.Net.NetworkCredential('', $secure)).Password.Trim()
if (-not $token) { $token = $saved }
if (-not $token -or $token.Length -lt 16) {
    throw 'Enter the MCP_AUTH_TOKEN set in the stack (at least 16 characters).'
}

# An MCP "initialize" request: proves the endpoint is the MCP server and that it accepts the token.
Write-Host "Checking $endpoint ..."
$initialize = @{
    jsonrpc = '2.0'
    id      = 1
    method  = 'initialize'
    params  = @{
        protocolVersion = '2025-06-18'
        capabilities    = @{}
        clientInfo      = @{ name = 'connect-claude'; version = '1.0.0' }
    }
} | ConvertTo-Json -Depth 5 -Compress
$headers = @{ Authorization = "Bearer $token"; Accept = 'application/json, text/event-stream' }
try {
    $response = Invoke-WebRequest -Uri $endpoint -Method Post -Body $initialize -ContentType 'application/json' `
        -Headers $headers -UseBasicParsing -TimeoutSec 20
} catch {
    $status = $null
    if ($_.Exception.PSObject.Properties['Response'] -and $_.Exception.Response) {
        $status = [int]$_.Exception.Response.StatusCode
    }
    if ($status -eq 401) { throw "The MCP server at $endpoint rejected the token. Use the MCP_AUTH_TOKEN set in the stack." }
    if ($status) { throw "The MCP server at $endpoint answered with HTTP $status." }
    throw "Cannot reach $endpoint ($($_.Exception.Message)). Is the stack running, and is port 8097 reachable from this computer?"
}
if ([string]$response.Content -notmatch '"serverInfo"') {
    throw "$endpoint answered, but not like an MCP server. Check the URL."
}
Write-Host 'The MCP server accepted the token.' -ForegroundColor Green

# With the token, /healthz also tells whether the MCP server could sign in to Jellyfin.
$base = $endpoint.Substring(0, $endpoint.Length - '/mcp'.Length)
try {
    $health = Invoke-RestMethod -Uri "$base/healthz" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 10
    if ($health.PSObject.Properties['connection']) {
        Write-Host "Connection to Jellyfin: $($health.connection)"
        if ($health.PSObject.Properties['lastError']) { Write-Warning "Last error: $($health.lastError)" }
    }
} catch {
    # Only a bonus: a reverse proxy may forward /mcp alone.
}

if ([Environment]::OSVersion.Platform -ne 'Win32NT') {
    Write-Host ''
    Write-Host 'Add these lines to your shell profile, then restart Claude Code:'
    Write-Host "  export JELLYFIN_MCP_URL='$endpoint'"
    Write-Host "  export JELLYFIN_MCP_TOKEN='<the token you just entered>'"
    return
}

[Environment]::SetEnvironmentVariable('JELLYFIN_MCP_URL', $endpoint, 'User')
[Environment]::SetEnvironmentVariable('JELLYFIN_MCP_TOKEN', $token, 'User')
$env:JELLYFIN_MCP_URL = $endpoint
$env:JELLYFIN_MCP_TOKEN = $token

Write-Host ''
Write-Host "Saved JELLYFIN_MCP_URL ($endpoint) and JELLYFIN_MCP_TOKEN for your Windows user." -ForegroundColor Green
Write-Host 'Next: restart Claude Code (the desktop app, or the terminal you start claude from), open this'
Write-Host 'folder and approve the "jellyfin" MCP server. /mcp shows whether it is connected.'
