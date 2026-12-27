import type { HumanProfile, HumanRole, IApproverDirectory } from 'fitalyagents'
import type { EmployeeRepository, EmployeeRow } from '../storage/repositories/employees.js'

/** The registered employees, found by their id or by their voice. */
export function buildApproverDirectory(
  employees: EmployeeRepository,
  storeId: string,
): IApproverDirectory {
  const toProfile = (employee: EmployeeRow): HumanProfile => ({
    id: employee.id,
    name: employee.name,
    role: employee.role as HumanRole,
    org_id: storeId,
    store_id: storeId,
    approval_limits: employee.approval_limits,
  })

  return {
    find(id) {
      const employee = employees.findById(id) ?? employees.findByVoiceId(id)
      return employee ? toProfile(employee) : null
    },
    list: () => employees.list().map(toProfile),
  }
}
