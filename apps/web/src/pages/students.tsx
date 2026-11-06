// import { useEffect, useState } from 'react'

export function StudentsPage() {
    // const [students, setStudents] = useState([])

    // useEffect(() => {
    //     fetch('http://localhost:3000/students')
    //     .then(response => response.json())
    //     .then(data => setStudents(data.students))
    // }, [])

    const students = [
        { id: 1, name: "John Doe", email: "john.doe@email.com", role: "student" }
    ]


    return (
        <div>
            <ul>
                {students.map(student => {
                    return <li key={student.id}>{student.name}</li>
                })}
            </ul>
        </div>
    )
}
