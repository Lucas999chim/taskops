"""Operator implementations.

The catalog imports each operator module. This package does not: credentials
imports process_group, and importing the operators here cycles through
connection_refs before that module has finished loading.
"""
