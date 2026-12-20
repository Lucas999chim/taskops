"""API router aggregator.

The domain routers live in sibling modules; this module keeps the historical
``from app.api.routes import router`` import stable.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends

from app.api.admin_routes import router as admin_router
from app.api.audit_routes import router as audit_router
from app.api.connection_routes import router as connection_router
from app.api.dag_delete_routes import router as dag_delete_router
from app.api.dag_execution_routes import router as dag_execution_router
from app.api.dag_routes import router as dag_router
from app.api.deps import require_session
from app.api.folder_acl_routes import router as folder_acl_router
from app.api.identity_routes import router as identity_router
from app.api.operator_routes import router as operator_router
from app.api.run_routes import router as run_router
from app.api.service_account_routes import router as service_account_router
from app.api.task_transfer_routes import router as task_transfer_router
from app.api.user_admin_routes import router as user_admin_router
from app.api.variable_routes import router as variable_router

router = APIRouter(dependencies=[Depends(require_session)])
router.include_router(service_account_router)
router.include_router(task_transfer_router)
router.include_router(dag_router)
router.include_router(dag_execution_router)
router.include_router(connection_router)
router.include_router(operator_router)
router.include_router(run_router)
router.include_router(audit_router)
router.include_router(variable_router)
router.include_router(identity_router)
router.include_router(dag_delete_router)
router.include_router(folder_acl_router)
router.include_router(admin_router)
router.include_router(user_admin_router)
