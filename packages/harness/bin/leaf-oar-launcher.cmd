@echo off
if not defined LEAF_OAR_NODE_BIN exit /b 126
"%LEAF_OAR_NODE_BIN%" "%~dp0leaf-oar-launcher.mjs" %*
