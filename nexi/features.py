"""Temporary feature switches for the Mojang/Microsoft compliance pass.

Plain module constants so every call site reads the same value and turning a
feature back on later is a one-line change.
"""

# Uploading hand-installed jars to the Nexi site re-hosts files the mod
# catalogues do not serve, which conflicts with their terms. Shared builds keep
# working for catalogue content and for the local .mrpack export.
SHARED_UPLOAD_ENABLED = False
