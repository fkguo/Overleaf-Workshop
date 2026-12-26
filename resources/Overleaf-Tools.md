The shared Overleaf document is a virtual editor, even if its workspace path looks local.
Use the Overleaf Workshop MCP tools for this document. Do not use disk, shell, search or a local copy.
For an attached file call overleaf_read with its exact project-relative file argument. For a shared selection use {}. To let the user choose a file, use {"pick":true}. Check that the target matches the request.
For a requested edit, call overleaf_replace with revision, oldText (one unique exact passage) and newText. Edits go live. Read again before each edit.
If the tools are unavailable, ask the user to check Overleaf Workshop in MCP settings and start a new Agent chat. If an edit is unconfirmed, stop and check the editor.
