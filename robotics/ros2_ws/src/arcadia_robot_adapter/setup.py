from setuptools import find_packages, setup

package_name = "arcadia_robot_adapter"

setup(
    name=package_name,
    version="0.1.0",
    packages=find_packages(exclude=["test"]),
    data_files=[
        ("share/ament_index/resource_index/packages", ["resource/" + package_name]),
        ("share/" + package_name, ["package.xml"]),
    ],
    install_requires=["setuptools"],
    zip_safe=True,
    maintainer="ARCADIA",
    maintainer_email="shachcha01@gmail.com",
    description="ARCADIA <-> standard ROS 2 interfaces adapter for real robots",
    license="MIT",
    entry_points={
        "console_scripts": [
            "standard_bridge = arcadia_robot_adapter.standard_bridge:main",
        ],
    },
)
