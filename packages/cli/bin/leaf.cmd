@echo off
setlocal
if not "%LEAF_NODE_BIN%"=="" goto leaf_node_ready
if exist "%~dp0..\node\node.exe" set "LEAF_NODE_BIN=%~dp0..\node\node.exe"
if exist "%~dp0node.exe" set "LEAF_NODE_BIN=%~dp0node.exe"
if "%LEAF_NODE_BIN%"=="" set "LEAF_NODE_BIN=node"
:leaf_node_ready
"%LEAF_NODE_BIN%" "%~dp0leaf.mjs" %*
exit /b %ERRORLEVEL%
