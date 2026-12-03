"""Build token-saver-<version>.vsix without vsce (blocked by the npm registry here).

  python -I tools/pack.py        -> token-saver-<version>.vsix in the project root
A .vsix is a zip: [Content_Types].xml + extension.vsixmanifest + the extension under extension/.
"""
import json
import os
import zipfile
from xml.sax.saxutils import escape

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INCLUDE = ["package.json", "extension.js", "NOTICE", "README.md", "lib", "media", "python"]

pkg = json.load(open(os.path.join(ROOT, "package.json"), encoding="utf-8"))
files = []
for item in INCLUDE:
    p = os.path.join(ROOT, item)
    if os.path.isfile(p):
        files.append(item)
    elif os.path.isdir(p):
        for d, _, names in os.walk(p):
            if "__pycache__" in d:
                continue
            files += [os.path.relpath(os.path.join(d, n), ROOT).replace(os.sep, "/") for n in names]

exts = sorted({os.path.splitext(f)[1] or ".txt" for f in files} | {".vsixmanifest", ".json"})
mime = {".json": "application/json", ".js": "application/javascript", ".html": "text/html", ".md": "text/markdown",
        ".py": "text/plain", ".vsixmanifest": "text/xml", ".txt": "text/plain", ".png": "image/png"}
content_types = ('<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                 + "".join(f'<Default Extension="{e}" ContentType="{mime.get(e, "application/octet-stream")}"/>' for e in exts) + "</Types>")
manifest = f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{pkg['name']}" Version="{pkg['version']}" Publisher="{pkg['publisher']}"/>
    <DisplayName>{escape(pkg['displayName'])}</DisplayName>
    <Description xml:space="preserve">{escape(pkg['description'])}</Description>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{pkg['engines']['vscode']}"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace"/>
    </Properties>
    {f'<Icon>extension/{pkg["icon"]}</Icon>' if pkg.get('icon') else ''}
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>{f'<Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/{pkg["icon"]}" Addressable="true"/>' if pkg.get('icon') else ''}</Assets>
</PackageManifest>"""

out = os.path.join(ROOT, f"{pkg['name']}-{pkg['version']}.vsix")
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("[Content_Types].xml", content_types)
    z.writestr("extension.vsixmanifest", manifest)
    for f in files:
        z.write(os.path.join(ROOT, f), "extension/" + f)
print(out, len(files), "files")
